// src-tauri/src/preview.rs
//
// Native child-webview previews: one webview per terminal, label
// "preview-<terminalId>", parented to the main window. The renderer owns
// bounds and visibility (the webview is glued to a placeholder div and shown
// only while that div is mounted with no overlay above it); this module owns
// creation, navigation, and turning wry callbacks into `preview:state` /
// `preview:popup` events. State flows one way: commands drive the webview,
// events update the store — the store never echoes a url back (that loop was
// the old iframe model's bug class).
//
// Every command only puts a job on one queue; the `preview` thread runs them
// one at a time, each as an event-loop task on the UI thread. Two reasons:
// - A synchronous command runs inside the main webview's WebView2 IPC
//   callback. WebView2 delivers no further callback until that one returns,
//   so creating a webview there waits forever for its own completion and
//   freezes the app. An event-loop task runs outside any callback.
// - Creation takes a while and pumps messages, so later calls arrive while it
//   runs. The queue holds them back: they act on the finished webview, in
//   call order, and a pane killed meanwhile still gets its webview closed.
use std::sync::mpsc;

use serde::{Deserialize, Serialize};
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, WebviewUrl};

pub fn preview_label(terminal_id: &str) -> String {
    format!("preview-{terminal_id}")
}

/// The preview renders the open web; anything that isn't http(s) (file:,
/// javascript:, custom schemes) is refused at the navigation gate. So is the
/// app's own origin: a second copy of the app would run there, on the main
/// window's stored state. Other `*.localhost` names stay allowed, they are
/// common for dev servers.
fn is_previewable(url: &url::Url, dev_url: Option<&url::Url>) -> bool {
    const APP_HOSTS: [&str; 4] = [
        "tauri.localhost",
        "ipc.localhost",
        "asset.localhost",
        "swarmterm-media.localhost",
    ];
    matches!(url.scheme(), "http" | "https")
        && !url.host_str().is_some_and(|h| APP_HOSTS.contains(&h))
        && dev_url.is_none_or(|dev| dev.origin() != url.origin())
}

/// Where a dev build loads the app from; `None` in a built app.
fn dev_url(app: &AppHandle) -> Option<url::Url> {
    app.config()
        .build
        .dev_url
        .clone()
        .filter(|_| tauri::is_dev())
}

/// App commands answer the main webview only. Tauri's capability covers
/// plugin commands; ours it allows for every page of a local origin, and on
/// Windows its scripts also run in subframes, so a previewed page could reach
/// them by framing the app's origin.
pub fn main_webview_only(
    commands: impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    move |invoke| {
        if invoke.message.webview_ref().label() == "main" {
            return commands(invoke);
        }
        invoke
            .resolver
            .reject("Commands are available only in the main webview");
        true
    }
}

/// Logical px relative to the main window — same convention the renderer's
/// getBoundingClientRect produces. camelCase to match the TS caller.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Bounds {
    fn rect(&self) -> tauri::Rect {
        tauri::Rect {
            position: LogicalPosition::new(self.x, self.y).into(),
            size: LogicalSize::new(self.width.max(1.0), self.height.max(1.0)).into(),
        }
    }
}

/// Wire shape consumed by `onPreviewState` in src/tauri/preview.ts — renames
/// break the browser column. Absent fields are omitted (not null) so the TS
/// side can use plain optional properties.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewStateEvent {
    pub terminal_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loading: Option<bool>,
}

/// Wire shape consumed by `onPreviewPopup` in src/tauri/preview.ts.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewPopupEvent {
    pub terminal_id: String,
    pub url: String,
}

/// Wire shape consumed by `onPreviewClosed` in src/tauri/preview.ts. Emitted
/// whenever Rust closes a webview outside the renderer's own `closePreview`
/// call (pane killed, shell exited on its own) — the renderer's visibility
/// effects assume a webview's lifetime is bounded by their own setup/cleanup,
/// so a Rust-side close must tell the store or the next `preview_open`
/// recreates the webview hidden with nothing left to show it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewClosedEvent {
    pub terminal_id: String,
}

/// One queued action on a terminal's preview.
#[derive(Debug, Clone, PartialEq)]
enum Op {
    /// Create the webview (hidden), or navigate the existing one.
    Open(url::Url, Bounds),
    Drive(Drive),
    /// `notify`: Rust closed it on its own, so tell the renderer.
    Close {
        notify: bool,
    },
}

/// Actions on an existing webview; dropped when there is none.
#[derive(Debug, Clone, PartialEq)]
enum Drive {
    Navigate(url::Url),
    Reload,
    Back,
    Forward,
    SetBounds(Bounds),
    SetVisible(bool),
}

/// The webviews `apply` works on; a fake in the tests.
trait Views {
    fn exists(&self, terminal_id: &str) -> bool;
    fn create(&self, terminal_id: &str, url: url::Url, bounds: Bounds);
    fn drive(&self, terminal_id: &str, action: Drive);
    fn close(&self, terminal_id: &str);
    fn notify_closed(&self, terminal_id: &str);
}

fn apply(views: &impl Views, terminal_id: &str, op: Op) {
    match (op, views.exists(terminal_id)) {
        (Op::Open(url, bounds), false) => views.create(terminal_id, url, bounds),
        (Op::Open(url, _), true) => views.drive(terminal_id, Drive::Navigate(url)),
        (Op::Drive(action), true) => views.drive(terminal_id, action),
        (Op::Close { notify }, true) => {
            views.close(terminal_id);
            if notify {
                views.notify_closed(terminal_id);
            }
        }
        (Op::Drive(_) | Op::Close { .. }, false) => {}
    }
}

type Job = (String, Op);

/// The sending half of the preview queue (managed state). Sending never
/// blocks, so it is safe from the UI thread and from synchronous commands,
/// which is what keeps the jobs in IPC order.
pub struct PreviewQueue(mpsc::Sender<Job>);

/// Start the `preview` thread. Called once from `setup`.
pub fn init(app: &AppHandle) {
    let (tx, rx) = mpsc::channel::<Job>();
    app.manage(PreviewQueue(tx));
    let app = app.clone();
    let spawned = std::thread::Builder::new()
        .name("preview".into())
        .spawn(move || {
            work(rx, |(terminal_id, op), done| {
                let views = app.clone();
                let _ = app.run_on_main_thread(move || {
                    apply(&views, &terminal_id, op);
                    let _ = done.send(());
                });
            })
        });
    if let Err(e) = spawned {
        eprintln!("preview: no worker thread: {e}");
    }
}

/// Hand each job to `run` and wait until it reports done (or drops `done`,
/// as the event loop does on exit) before taking the next one.
fn work(jobs: mpsc::Receiver<Job>, mut run: impl FnMut(Job, mpsc::Sender<()>)) {
    for job in jobs {
        let (done, finished) = mpsc::channel();
        run(job, done);
        let _ = finished.recv();
    }
}

fn enqueue(app: &AppHandle, terminal_id: String, op: Op) {
    if let Some(queue) = app.try_state::<PreviewQueue>() {
        let _ = queue.0.send((terminal_id, op));
    }
}

/// The pane is gone (killed, or its shell exited): close its preview, also
/// one still being created, and tell the renderer if there was one.
pub fn close_for_dead_pane(app: &AppHandle, terminal_id: &str) {
    enqueue(app, terminal_id.to_string(), Op::Close { notify: true });
}

fn emit_state(app: &AppHandle, ev: PreviewStateEvent) {
    let _ = app.emit("preview:state", &ev);
}

impl Views for AppHandle {
    fn exists(&self, terminal_id: &str) -> bool {
        self.get_webview(&preview_label(terminal_id)).is_some()
    }

    /// Created hidden: the renderer decides visibility (focused pane, no
    /// overlay) via preview_set_visible, so a background agent opening a
    /// preview never paints over whatever the user is looking at. Errors are
    /// logged only — a failing preview must never take the app down, and the
    /// pop-out button remains the escape hatch (spec: fail soft).
    fn create(&self, terminal_id: &str, url: url::Url, bounds: Bounds) {
        let Some(window) = self.get_window("main") else {
            return eprintln!("preview: no main window");
        };
        let tid_load = terminal_id.to_string();
        let tid_title = terminal_id.to_string();
        let tid_popup = terminal_id.to_string();
        let app_popup = self.clone();
        let dev_nav = dev_url(self);
        let dev_popup = dev_nav.clone();
        let builder = WebviewBuilder::new(preview_label(terminal_id), WebviewUrl::External(url))
            // A page opening must not take the keyboard from the terminal.
            .focused(false)
            // The gate agent-supplied and in-page navigations share; the omnibox
            // is looser (it turns junk into searches) but only ever submits http(s).
            .on_navigation(move |url| is_previewable(url, dev_nav.as_ref()))
            .on_page_load(move |webview, payload| {
                emit_state(
                    webview.app_handle(),
                    PreviewStateEvent {
                        terminal_id: tid_load.clone(),
                        url: Some(payload.url().to_string()),
                        title: None,
                        loading: Some(matches!(payload.event(), PageLoadEvent::Started)),
                    },
                );
            })
            .on_document_title_changed(move |webview, title| {
                emit_state(
                    webview.app_handle(),
                    PreviewStateEvent {
                        terminal_id: tid_title.clone(),
                        url: None,
                        title: Some(title),
                        loading: None,
                    },
                );
            })
            // Popups become an in-place navigation (mobile-browser style): Deny
            // the OS window, hand the URL to the renderer, which navigates this
            // same preview — session history keeps Back working.
            .on_new_window(move |url, _features| {
                if is_previewable(&url, dev_popup.as_ref()) {
                    let _ = app_popup.emit(
                        "preview:popup",
                        &PreviewPopupEvent {
                            terminal_id: tid_popup.clone(),
                            url: url.to_string(),
                        },
                    );
                }
                NewWindowResponse::Deny
            });

        let rect = bounds.rect();
        match window.add_child(builder, rect.position, rect.size) {
            Ok(webview) => {
                let _ = webview.hide();
            }
            Err(e) => eprintln!("preview: add_child failed: {e}"),
        }
    }

    fn drive(&self, terminal_id: &str, action: Drive) {
        let Some(webview) = self.get_webview(&preview_label(terminal_id)) else {
            return;
        };
        let result = match action {
            Drive::Navigate(url) => webview.navigate(url),
            Drive::Reload => webview.reload(),
            // No cross-platform back/forward on tauri::Webview — driving the
            // page's own session history via eval is the supported route. A
            // back on an empty history is a silent no-op, which is exactly the
            // behaviour the store's approximated enabled-state expects.
            Drive::Back => webview.eval("history.back()"),
            Drive::Forward => webview.eval("history.forward()"),
            // One native call instead of set_position + set_size: during a
            // sidebar/split drag this runs every frame.
            Drive::SetBounds(bounds) => webview.set_bounds(bounds.rect()),
            Drive::SetVisible(true) => webview.show(),
            Drive::SetVisible(false) => webview.hide(),
        };
        if let Err(e) = result {
            eprintln!("preview: {e}");
        }
    }

    fn close(&self, terminal_id: &str) {
        if let Some(webview) = self.get_webview(&preview_label(terminal_id)) {
            let _ = webview.close();
        }
    }

    fn notify_closed(&self, terminal_id: &str) {
        let _ = self.emit(
            "preview:closed",
            &PreviewClosedEvent {
                terminal_id: terminal_id.to_string(),
            },
        );
    }
}

/// Admin policy, then the address gate: every url a command brings in.
fn checked_url(app: &AppHandle, url: &str) -> Result<url::Url, String> {
    app.state::<crate::pty::AppState>()
        .admin_policy
        .check(crate::policy::Lock::PreviewBrowser)?;
    let target: url::Url = url.parse().map_err(|e: url::ParseError| e.to_string())?;
    if !is_previewable(&target, dev_url(app).as_ref()) {
        return Err(format!("{target} is not allowed in a preview"));
    }
    Ok(target)
}

/// Create the terminal's preview webview, or navigate the existing one.
#[tauri::command]
pub fn preview_open(
    app: AppHandle,
    terminal_id: String,
    url: String,
    bounds: Bounds,
) -> Result<(), String> {
    let target = checked_url(&app, &url)?;
    enqueue(&app, terminal_id, Op::Open(target, bounds));
    Ok(())
}

#[tauri::command]
pub fn preview_navigate(app: AppHandle, terminal_id: String, url: String) -> Result<(), String> {
    let target = checked_url(&app, &url)?;
    enqueue(&app, terminal_id, Op::Drive(Drive::Navigate(target)));
    Ok(())
}

#[tauri::command]
pub fn preview_reload(app: AppHandle, terminal_id: String) {
    enqueue(&app, terminal_id, Op::Drive(Drive::Reload));
}

#[tauri::command]
pub fn preview_back(app: AppHandle, terminal_id: String) {
    enqueue(&app, terminal_id, Op::Drive(Drive::Back));
}

#[tauri::command]
pub fn preview_forward(app: AppHandle, terminal_id: String) {
    enqueue(&app, terminal_id, Op::Drive(Drive::Forward));
}

#[tauri::command]
pub fn preview_set_bounds(app: AppHandle, terminal_id: String, bounds: Bounds) {
    enqueue(&app, terminal_id, Op::Drive(Drive::SetBounds(bounds)));
}

#[tauri::command]
pub fn preview_set_visible(app: AppHandle, terminal_id: String, visible: bool) {
    enqueue(&app, terminal_id, Op::Drive(Drive::SetVisible(visible)));
}

#[tauri::command]
pub fn preview_close(app: AppHandle, terminal_id: String) {
    enqueue(&app, terminal_id, Op::Close { notify: false });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn label_is_prefixed_terminal_id() {
        assert_eq!(preview_label("abc-123"), "preview-abc-123");
    }

    #[test]
    fn state_event_serializes_camelcase_and_omits_absent_fields() {
        let ev = PreviewStateEvent {
            terminal_id: "t1".into(),
            url: Some("https://a/".into()),
            title: None,
            loading: Some(true),
        };
        let json = serde_json::to_value(&ev).unwrap();
        assert_eq!(json["terminalId"], "t1");
        assert_eq!(json["url"], "https://a/");
        assert_eq!(json["loading"], true);
        assert!(json.get("title").is_none());
    }

    #[test]
    fn popup_event_serializes_camelcase() {
        let ev = PreviewPopupEvent {
            terminal_id: "t1".into(),
            url: "https://a/".into(),
        };
        let json = serde_json::to_value(&ev).unwrap();
        assert_eq!(json["terminalId"], "t1");
        assert_eq!(json["url"], "https://a/");
    }

    #[test]
    fn closed_event_serializes_camelcase() {
        let ev = PreviewClosedEvent {
            terminal_id: "t1".into(),
        };
        let json = serde_json::to_value(&ev).unwrap();
        assert_eq!(json["terminalId"], "t1");
    }

    #[test]
    fn address_gate_takes_the_web_but_no_other_scheme_or_the_app_itself() {
        let dev = "http://localhost:1420".parse().unwrap();
        let ok = |url: &str| is_previewable(&url.parse().unwrap(), Some(&dev));
        for url in [
            "http://a/",
            "https://a/",
            "http://localhost:3000/",
            "http://shop.localhost/",
        ] {
            assert!(ok(url), "{url}");
        }
        for url in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "http://tauri.localhost/",
            "https://TAURI.localhost/x",
            "http://ipc.localhost/",
            "http://asset.localhost/",
            "http://swarmterm-media.localhost/",
            "http://localhost:1420/x",
        ] {
            assert!(!ok(url), "{url}");
        }
        // In a built app that port is somebody else's dev server.
        assert!(is_previewable(&dev, None));
    }

    use std::cell::RefCell;
    use std::collections::BTreeSet;

    /// Records what happened; `open` is the set of live webviews.
    #[derive(Default)]
    struct Fake {
        open: RefCell<BTreeSet<String>>,
        log: RefCell<Vec<String>>,
    }

    impl Fake {
        fn note(&self, line: String) {
            self.log.borrow_mut().push(line);
        }
    }

    impl Views for Fake {
        fn exists(&self, id: &str) -> bool {
            self.open.borrow().contains(id)
        }
        fn create(&self, id: &str, url: url::Url, _: Bounds) {
            assert!(self.open.borrow_mut().insert(id.into()), "duplicate label");
            self.note(format!("create {id} {}", url.path()));
        }
        fn drive(&self, id: &str, action: Drive) {
            self.note(match action {
                Drive::Navigate(url) => format!("navigate {id} {}", url.path()),
                other => format!("{other:?} {id}"),
            });
        }
        fn close(&self, id: &str) {
            assert!(self.open.borrow_mut().remove(id));
            self.note(format!("close {id}"));
        }
        fn notify_closed(&self, id: &str) {
            self.note(format!("notify {id}"));
        }
    }

    const AREA: Bounds = Bounds {
        x: 0.0,
        y: 0.0,
        width: 10.0,
        height: 10.0,
    };

    fn open(path: &str) -> Op {
        Op::Open(format!("http://a{path}").parse().unwrap(), AREA)
    }

    fn close(notify: bool) -> Op {
        Op::Close { notify }
    }

    fn run(jobs: Vec<(&str, Op)>) -> (Vec<String>, BTreeSet<String>) {
        let fake = Fake::default();
        for (id, op) in jobs {
            apply(&fake, id, op);
        }
        (fake.log.into_inner(), fake.open.into_inner())
    }

    #[test]
    fn second_open_navigates_instead_of_creating_a_duplicate() {
        let (log, _) = run(vec![("t", open("/1")), ("t", open("/2"))]);
        assert_eq!(log, ["create t /1", "navigate t /2"]);
    }

    #[test]
    fn pane_killed_after_open_leaves_no_webview_and_tells_the_renderer_once() {
        // kill_terminal and read_loop both ask; then the renderer echoes.
        let (log, left) = run(vec![
            ("t", open("/")),
            ("t", close(true)),
            ("t", close(true)),
            ("t", close(false)),
        ]);
        assert_eq!(log, ["create t /", "close t", "notify t"]);
        assert!(left.is_empty());
    }

    #[test]
    fn close_and_reopen_creates_a_fresh_webview() {
        let (log, _) = run(vec![
            ("t", open("/1")),
            ("t", close(false)),
            ("t", open("/2")),
        ]);
        assert_eq!(log, ["create t /1", "close t", "create t /2"]);
    }

    #[test]
    fn actions_without_a_webview_are_dropped_and_panes_are_independent() {
        let (log, left) = run(vec![
            ("a", Op::Drive(Drive::SetVisible(true))),
            ("b", open("/")),
            ("a", close(true)),
            ("b", Op::Drive(Drive::SetBounds(AREA))),
            ("b", Op::Drive(Drive::SetVisible(true))),
        ]);
        assert_eq!(log[0], "create b /");
        assert!(log[1].starts_with("SetBounds"), "{log:?}");
        assert_eq!(log[2], "SetVisible(true) b");
        assert_eq!(log.len(), 3);
        assert!(left.contains("b"));
    }

    #[test]
    fn jobs_sent_during_a_slow_creation_wait_for_it_in_order() {
        let (tx, rx) = mpsc::channel::<Job>();
        let (started_tx, started) = mpsc::channel();
        let worker = std::thread::spawn(move || {
            let mut log = Vec::new();
            let mut creating = None;
            work(rx, |(_, op), done| {
                if let Some(finished) = creating.take() {
                    let finished: std::sync::Arc<std::sync::atomic::AtomicBool> = finished;
                    assert!(finished.load(std::sync::atomic::Ordering::SeqCst));
                }
                if matches!(op, Op::Open(..)) {
                    let finished = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
                    creating = Some(finished.clone());
                    started_tx.send(()).unwrap();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_millis(100));
                        finished.store(true, std::sync::atomic::Ordering::SeqCst);
                        done.send(()).unwrap();
                    });
                }
                // Other jobs drop `done`, like an event loop that has ended:
                // the worker must go on.
                log.push(op);
            });
            log
        });
        tx.send(("t".into(), open("/"))).unwrap();
        started.recv().unwrap();
        let rest = [
            Op::Drive(Drive::SetBounds(AREA)),
            Op::Drive(Drive::SetVisible(true)),
            close(true),
        ];
        for op in rest.clone() {
            tx.send(("t".into(), op)).unwrap();
        }
        drop(tx);
        let log = worker.join().unwrap();
        assert_eq!(log[0], open("/"));
        assert_eq!(log[1..], rest);
    }
}

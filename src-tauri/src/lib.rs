mod account_pools;
mod account_status;
mod accounts;
#[cfg_attr(feature = "corp", path = "admin_corp.rs")]
mod admin;
mod agent_policy;
mod agent_process;
mod agents;
mod child_priority;
mod claude_mod;
mod clipboard_media;
mod commands;
mod contained;
mod dev_defer;
mod dev_window;
mod devlog;
mod diagnostics;
pub mod dump_ui;
mod files;
mod folder_list;
mod git;
mod git_bash;
mod host_client;
mod json_style;
mod links;
mod marked_media;
mod mcp;
mod transfer_approval;
mod upgrade_restore;
// Public so `main.rs` can reach `--mcp-stdio` without booting Tauri.
mod first_run;
pub mod mcp_stdio;
mod pane_paths;
mod paste_image;
mod policy;
mod pool_wrapup;
mod prerequisites;
mod preview;
mod prof;
mod pty;
mod remote;
#[cfg(windows)]
pub mod remote_boot;
mod remote_catalog;
mod remote_commands;
mod remote_files;
mod remote_titles;
mod resubmit;
mod routine_cmd;
mod runtime_path;
mod sessions;
mod setup;
mod shell;
// Public so `main.rs` can reach `--statusline` without booting Tauri.
pub mod statusline;
// Public so `main.rs` can reach `--hook` without booting Tauri.
pub mod hook;
#[cfg(windows)]
mod task_api;
mod task_control;
mod task_guidance;
#[cfg(windows)]
mod task_install;
mod task_metrics;
#[cfg(windows)]
mod task_origins;
mod team_package;
mod terminal_env;
mod tray;
mod ui_watchdog;
mod voice;
mod warroom;
mod window_fit;

use pty::AppState;
use std::sync::atomic::Ordering;
use tauri::Manager;
use tauri::WindowEvent;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Before any thread can read the environment: decides (and removes)
    // the debug-only SWARMTERM_DEV_HIDDEN switch.
    let start_mode = dev_window::current();
    #[cfg(feature = "profiling")]
    install_named_runtime();
    tauri::Builder::default()
        // Admin policy is read before anything else runs, so no boot step
        // (MCP enrollment, restore spawns) can act before the locks apply.
        .manage(AppState {
            admin_policy: policy::load(),
            ..AppState::default()
        })
        .manage(host_client::HostHub::default())
        .manage(admin::Admin::default())
        .manage(voice::VoiceHub::default())
        .manage(clipboard_media_state())
        .manage(marked_media::MarkedMedia::default())
        .manage(voice::tts::TtsHub::default())
        .manage(voice::companion::Companion::default())
        .manage(voice_speech_hub())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(win) = app.get_window("main") {
                let _ = win.unminimize();
                let _ = win.show();
                let _ = win.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init())
        // Asynchronous on purpose (SWA-85): a synchronous scheme handler runs
        // inside WebView2's WebResourceRequested callback on the UI thread,
        // so every media read (up to 256 MB without a range, 8 MiB per range,
        // 32 MB documents) would stall the window under disk load. The label
        // is copied before the hop; the webview check stays in the handler.
        .register_asynchronous_uri_scheme_protocol(
            "swarmterm-media",
            |context, request, responder| {
                let app = context.app_handle().clone();
                let label = context.webview_label().to_string();
                tauri::async_runtime::spawn_blocking(move || {
                    let service = app.state::<std::sync::Arc<files::FileService>>();
                    responder.respond(files::media_response(&service, &label, request));
                });
            },
        )
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .setup(move |app| {
            #[cfg(windows)]
            std::thread::spawn(|| loop {
                let _ = swarmterm_task::archive::cleanup();
                std::thread::sleep(std::time::Duration::from_secs(3600));
            });
            #[cfg(windows)]
            let defer_host = app.config().identifier == "com.apooooh.swarmterm.gn"
                && remote_boot::configured(&app.path().app_local_data_dir()?)?;
            #[cfg(not(windows))]
            let defer_host = false;
            #[cfg(windows)]
            if defer_host {
                app.manage(remote_boot::Handoff::default());
            }
            crate::prof::start(app.handle());
            // The main window is `create: false` in tauri.conf.json and built
            // here from that same entry, because whether it may take focus is
            // a build-type fact (SWA-84, `dev_window`), not config: a second
            // copy of the whole `windows` array in a dev config would drift.
            // Built first so every `get_window("main")` below finds it.
            {
                let config = app
                    .config()
                    .app
                    .windows
                    .first()
                    .cloned()
                    .ok_or("tauri.conf.json defines no main window")?;
                let mut builder = tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?
                    .focused(start_mode.focused());
                if defer_host {
                    builder =
                        builder.initialization_script("window.__SWARM_BOOT_HANDOFF__ = true;");
                }
                builder.build()?;
            }
            // Before any pane exists that could ask for a preview.
            preview::init(app.handle());
            // UI-stall watchdog (SWA-85): stall log always, dumps opt-in.
            crate::diagnostics::init(app.handle());
            // New install or not (SWA-83): decided from the app data dir
            // before anything below writes a marker file into it.
            crate::first_run::init(app.handle());
            // The servers an agent may ask root for; off until read.
            crate::admin::init(app.handle());
            // SWA-88: prompt fingerprints expire on a timer, not only when
            // the next request happens to sweep them.
            crate::resubmit::spawn_expiry(app.handle().clone());
            // Before any pane, routine or other child process spawns: the
            // user's env policy from the last run (admin policy applied), not
            // the built-in default.
            match app.path().app_data_dir() {
                Ok(dir) => app
                    .state::<AppState>()
                    .load_env_policy(dir.join("env-policy.json")),
                Err(e) => {
                    eprintln!("env policy: no app data dir ({e}); the setting is not persisted");
                    let state = app.state::<AppState>();
                    crate::terminal_env::publish_child_policy(state.env_policy_snapshot());
                }
            }
            // The window title (taskbar, Alt+Tab) comes from tauri.conf.json,
            // which is shared by both editions; the edition is a compile-time
            // fact, so the binary sets it rather than a second config copy of
            // the whole `windows` array.
            if policy::EDITION == policy::Edition::Corp {
                if let Some(win) = app.get_window("main") {
                    let _ = win.set_title(policy::EDITION.product_name());
                }
            }
            app.manage(child_priority::ChildPriority::default());
            app.manage(std::sync::Arc::new(files::FileService::new(
                app.path().app_data_dir()?.join("local-history"),
            )));
            // The configured 1280×820 overflows small displays (on a MacBook
            // the Dock covers the bottom edge), so clamp the window to the
            // monitor's work area and center it. The window is created with
            // `visible: false` and shown later by the renderer, so resizing
            // here never flashes.
            if let Some(win) = app.get_window("main") {
                let monitor = win
                    .current_monitor()
                    .ok()
                    .flatten()
                    .or_else(|| win.primary_monitor().ok().flatten());
                if let Some(monitor) = monitor {
                    let wa = monitor.work_area();
                    let desired = win.outer_size().unwrap_or(wa.size);
                    let fit = window_fit::fit_to_work_area(
                        (wa.position.x, wa.position.y),
                        (wa.size.width, wa.size.height),
                        (desired.width, desired.height),
                    );
                    let _ = win.set_size(tauri::PhysicalSize::new(fit.width, fit.height));
                    let _ = win.set_position(tauri::PhysicalPosition::new(fit.x, fit.y));
                }
            }
            tray::setup_tray(app)?;
            // Register the MCP server at Claude's user scope (~/.claude.json)
            // instead of dropping a .mcp.json into every project. One-shot,
            // idempotent, log-only.
            // The Settings → MCP opt-outs must be known before the first
            // writer runs, or a switched-off profile is re-enrolled at boot.
            // DisableMcp turns every profile's switch off: the writers below
            // then remove our entries instead of (re)adding them.
            crate::mcp::toggle::set_policy_off(app.state::<AppState>().admin_policy.disable_mcp);
            if let Ok(dir) = app.path().app_data_dir() {
                crate::mcp::toggle::load(dir.join("swarmterm-mcp-disabled.json"));
                // Before any pane starts: a profile added while the app was
                // closed must be linked before its first `claude` writes.
                crate::sessions::share::init(dir);
                if let Ok(accounts) = crate::accounts::list(app.handle()) {
                    crate::sessions::share::repair(&accounts);
                }
            }
            // Claude Code: the user-scope MCP entry (~/.claude.json) and
            // `swarmterm --hook` under its hook events in settings.json, so
            // panes report exact working/blocked/idle edges. Additive (the
            // user's own groups survive), idempotent, never blocks boot, and
            // only for a CLI that is installed (SWA-83). Synchronous because
            // hooks are snapshotted at session start and restored panes spawn
            // right after the renderer mounts. Codex's hooks need a
            // `codex --help` probe of up to 3 s, so they go to a blocking
            // worker; a Codex pane spawned meanwhile waits for it
            // (`setup::ensure_for_agent`). Outcomes: Settings → Setup.
            crate::setup::boot(app.handle());
            // SWA-123: Swarmterm's Claude Code usage mod, written off the UI
            // thread; pane spawns only read the ready folder.
            crate::claude_mod::start(
                app.handle(),
                app.state::<AppState>()
                    .admin_policy
                    .is_locked(crate::policy::Lock::AccountPool),
            );
            // Voice dictation endpoint (SWA-12): named pipe + discovery file
            // for buzzkey; follows Settings → Voice. Failure is logged only.
            crate::voice::init(app.handle());
            // Terminal host switch (SWA-55); the host starts with the first
            // pane that needs it, not here.
            if !defer_host {
                start_host_services(app.handle());
            }
            #[cfg(windows)]
            remote_boot::attend(app.handle(), defer_host);
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                let state = app.state::<AppState>();
                if !state.quitting.load(Ordering::SeqCst) {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(preview::main_webview_only(tauri::generate_handler![
            devlog::dev_log,
            diagnostics::diagnostics_get,
            diagnostics::diagnostics_set,
            diagnostics::debug_ui_stall,
            diagnostics::diagnostics_pool_log,
            diagnostics::diagnostics_remote_input_log,
            diagnostics::diagnostics_remote_log,
            #[cfg(windows)]
            task_api::task_requests,
            #[cfg(windows)]
            task_api::task_decide,
            commands::tasks_snapshot,
            commands::tasks_manage,
            task_metrics::remote_task_sample,
            task_control::remote_task_control,
            commands::files_open_context,
            commands::confirm_quit,
            commands::window_reveal,
            commands::quit_hosted_count,
            commands::run_routine_command,
            team_package::team_package_get,
            team_package::run::team_package_set_source,
            team_package::run::team_package_preview,
            team_package::run::team_package_run,
            commands::save_clipboard_image,
            commands::files_request,
            commands::files_watch,
            commands::media_check_detected,
            commands::media_open,
            commands::clipboard_media_set_enabled,
            commands::child_priority_set,
            commands::env_policy_set,
            commands::agent_policy_set,
            commands::war_room_pane_labels_set,
            commands::remote_session_titles,
            commands::remote_secret,
            admin::admin_state,
            admin::admin_answer,
            admin::admin_deny,
            admin::admin_end,
            admin::admin_enable,
            admin::admin_probe,
            admin::admin_server_add,
            admin::admin_server_remove,
            commands::remote_desktop_ready,
            commands::save_boot_panes,
            commands::remote_boot_manage,
            commands::remote_boot_pulse,
            commands::remote_boot_report,
            commands::remote_agent_tree,
            commands::remote_thread_update,
            commands::remote_tool_detail,
            commands::remote_model,
            commands::remote_codex_usage,
            commands::remote_commands,
            commands::remote_catalog,
            commands::remote_file_search,
            commands::remote_attachment,
            commands::remote_attachment_panes,
            commands::remote_attachment_image,
            commands::policy_get,
            commands::media_save_marked,
            commands::media_read_opened_image,
            commands::media_read_remote_chunk,
            commands::media_read_remote_image,
            commands::files_unwatch,
            commands::create_terminal,
            commands::write_terminal,
            commands::write_terminal_checked,
            commands::ack_output,
            commands::release_output,
            host_client::terminal_host_get_settings,
            host_client::terminal_host_set_settings,
            host_client::terminal_host_status,
            host_client::terminal_host_detached,
            upgrade_restore::deployment_request,
            upgrade_restore::deployment_restored,
            host_client::terminal_host_keep,
            host_client::terminal_host_release,
            voice::voice_focus_response,
            voice::voice_insert_result,
            voice::voice_indicator_stop,
            voice::voice_turn_event,
            voice::voice_tts_stop,
            voice::voice_tts_test,
            voice::voice_tts_status,
            voice::voice_get_settings,
            voice::voice_set_settings,
            voice::companion::voice_companion_status,
            voice::companion::voice_companion_check,
            voice::companion::voice_companion_install,
            voice::companion::voice_companion_start,
            voice::companion::voice_companion_quit,
            voice::companion::voice_companion_set_autostart,
            voice::companion::voice_companion_probe,
            voice::voice_dictation_toggle,
            voice::voice_dictation_cancel,
            voice::voice_speech_status,
            voice::voice_model_download,
            voice::voice_model_cancel,
            voice::voice_model_delete,
            commands::resize_terminal,
            commands::kill_terminal,
            commands::war_room_join,
            commands::war_room_leave,
            commands::war_room_rooms,
            commands::war_room_create,
            commands::war_room_rename,
            commands::war_room_delete,
            commands::war_room_moderator_send,
            commands::report_agent_state,
            commands::terminal_agent_alive,
            commands::terminal_background_work,
            commands::terminal_live_session,
            commands::list_available_shells,
            commands::windows_build_number,
            commands::list_available_agents,
            commands::list_agent_accounts,
            commands::save_agent_account,
            commands::delete_agent_account,
            commands::get_default_account_names,
            commands::set_default_account_name,
            commands::list_account_pools,
            commands::save_account_pool,
            commands::delete_account_pool,
            commands::set_account_block,
            commands::pool_wrapup_arm,
            commands::pool_wrapup_claim,
            commands::pool_handoffs_current,
            commands::pool_wrapup_disarm,
            commands::get_account_status,
            commands::configure_account_mcp,
            commands::swarmterm_mcp_profiles,
            commands::set_swarmterm_mcp,
            commands::inspect_account_mcp,
            commands::list_agent_sessions,
            commands::list_resume_catalog,
            commands::verify_resume_session,
            commands::read_agent_thread,
            commands::transfer_agent_session,
            commands::confirm_session_transfer,
            commands::matches_claude_recipient,
            commands::get_session_share,
            commands::set_session_share,
            commands::inspect_saved_workspace,
            commands::set_claude_statusline,
            commands::statusline_settings_get,
            commands::codex_statusline_apply,
            commands::codex_statusline_status,
            commands::codex_statusline_release,
            commands::statusline_settings_set,
            commands::statusline_preview,
            commands::setup_status,
            commands::setup_recheck,
            first_run::setup_wizard_state,
            first_run::setup_wizard_finish,
            first_run::setup_api_key_vars,
            commands::resolve_path_link,
            commands::resolve_dir_link,
            commands::reported_cwd_allowed,
            commands::list_folders,
            commands::find_available_editor,
            commands::open_in_editor,
            commands::reveal_in_file_manager,
            commands::git_list_worktrees,
            commands::git_get_changed_files,
            commands::git_get_file_diff,
            commands::git_get_commit_info,
            commands::git_create_worktree,
            commands::git_clear_worktree,
            commands::git_branch_unmerged_count,
            commands::git_merge_readiness,
            commands::ensure_repo_with_commit,
            preview::preview_open,
            preview::preview_navigate,
            preview::preview_reload,
            preview::preview_back,
            preview::preview_forward,
            preview::preview_set_bounds,
            preview::preview_set_visible,
            preview::preview_close,
        ]))
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, event| {
            if let tauri::RunEvent::Exit = event {
                crate::prof::dump("exit");
                crate::mcp::shutdown();
                crate::admin::shutdown(_app);
                // Clipboard images are private: delete our PNGs on every exit.
                #[cfg(windows)]
                _app.state::<clipboard_media::ClipboardMedia>().shutdown();
                // Marked copies are temporary too (the originals stay as they were).
                _app.state::<marked_media::MarkedMedia>().shutdown();
            }
            // macOS: clicking the Dock icon while the window is hidden
            // (close-to-tray) fires Reopen — re-show like the tray's "Show".
            // Other platforms get here via the single-instance plugin instead.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                crate::tray::show_main(_app);
            }
        });
}

#[cfg(windows)]
fn clipboard_media_state() -> clipboard_media::ClipboardMedia {
    clipboard_media::ClipboardMedia::default()
}
#[cfg(not(windows))]
fn clipboard_media_state() {}

/// Built-in speech source state (SWA-38); Windows-only like the voice pipe.
#[cfg(windows)]
fn voice_speech_hub() -> voice::speech::SpeechHub {
    voice::speech::SpeechHub::default()
}

#[cfg(not(windows))]
fn voice_speech_hub() {}

/// Profiling builds only: the same multi-thread runtime Tauri would create,
/// but with named workers so samply/WPA stacks group as `tokio-rt`.
#[cfg(feature = "profiling")]
fn install_named_runtime() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .thread_name("tokio-rt")
        .build()
        .expect("tokio runtime");
    let handle = rt.handle().clone();
    // Tauri only borrows a handle; the runtime must outlive the app.
    Box::leak(Box::new(rt));
    tauri::async_runtime::set(handle);
}

pub(crate) fn start_host_services(app: &tauri::AppHandle) {
    crate::host_client::init(app);
    // Boot the MCP server. Any failure is logged and swallowed: browser
    // preview via MCP just won't work for this run, but Swarmterm as a
    // whole still functions.
    let handle_for_mcp = app.clone();
    // DisableMcp: no listener at all, so panes get no SWARMTERM_MCP_URL.
    let mcp_allowed = !app.state::<AppState>().admin_policy.disable_mcp;
    tauri::async_runtime::spawn(async move {
        if !mcp_allowed {
            eprintln!("mcp: disabled by admin policy");
            return;
        }
        match crate::mcp::start(handle_for_mcp).await {
            Ok(url) => eprintln!("mcp: listening on {url}"),
            Err(e) => eprintln!("mcp: {e}"),
        }
    });
}

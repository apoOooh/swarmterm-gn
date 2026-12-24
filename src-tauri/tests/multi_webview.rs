//! With a preview open the main window holds two webviews, and Tauri then
//! no longer treats it as a `WebviewWindow`: a command taking one is rejected
//! before it runs and `get_webview_window("main")` returns `None`. Taking
//! `Window` instead is worse, because a preview's window is "main" too, so a
//! label check on it would let a web page through. Main-only commands take
//! `tauri::Webview` and check its label. This test parses `src/` and fails
//! for the other forms, and for a `Webview` command without the check.

use std::path::Path;
use syn::visit::Visit;

#[derive(Default)]
struct Finder {
    file: String,
    commands: usize,
    hits: Vec<String>,
}

fn is_command(attr: &syn::Attribute) -> bool {
    attr.path()
        .segments
        .last()
        .is_some_and(|s| s.ident == "command")
}

fn is_type(ty: &syn::Type, name: &str) -> bool {
    match ty {
        syn::Type::Path(p) => p.path.segments.last().is_some_and(|s| s.ident == name),
        syn::Type::Reference(r) => is_type(&r.elem, name),
        _ => false,
    }
}

/// Set by a `.label()` call or a call to a helper that makes one.
#[derive(Default)]
struct LabelCheck(bool);

impl<'ast> Visit<'ast> for LabelCheck {
    fn visit_expr_method_call(&mut self, call: &'ast syn::ExprMethodCall) {
        self.0 |= call.method == "label";
        syn::visit::visit_expr_method_call(self, call);
    }

    fn visit_expr_call(&mut self, call: &'ast syn::ExprCall) {
        if let syn::Expr::Path(p) = &*call.func {
            self.0 |= p
                .path
                .segments
                .last()
                .is_some_and(|s| s.ident == "files_main_only" || s.ident == "gate");
        }
        syn::visit::visit_expr_call(self, call);
    }
}

fn checks_label(f: &syn::ItemFn) -> bool {
    let mut check = LabelCheck::default();
    check.visit_block(&f.block);
    check.0
}

impl<'ast> Visit<'ast> for Finder {
    fn visit_item_fn(&mut self, f: &'ast syn::ItemFn) {
        if f.attrs.iter().any(is_command) {
            self.commands += 1;
            let takes = |name| {
                f.sig
                    .inputs
                    .iter()
                    .any(|arg| matches!(arg, syn::FnArg::Typed(a) if is_type(&a.ty, name)))
            };
            if takes("Window") {
                self.hits
                    .push(format!("{}: {} takes Window", self.file, f.sig.ident));
            }
            if takes("Webview") && !checks_label(f) {
                self.hits
                    .push(format!("{}: {} checks no label", self.file, f.sig.ident));
            }
        }
        syn::visit::visit_item_fn(self, f);
    }

    fn visit_ident(&mut self, ident: &'ast syn::Ident) {
        if ["WebviewWindow", "get_webview_window", "webview_windows"]
            .iter()
            .any(|name| ident == name)
        {
            self.hits.push(format!("{}: {ident}", self.file));
        }
    }
}

fn scan(dir: &Path, finder: &mut Finder) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            scan(&path, finder);
        } else if path.extension().is_some_and(|e| e == "rs") {
            finder.file = path.display().to_string();
            finder.visit_file(&syn::parse_file(&std::fs::read_to_string(&path).unwrap()).unwrap());
        }
    }
}

#[test]
fn nothing_depends_on_the_main_window_having_one_webview() {
    let mut finder = Finder::default();
    scan(
        &Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
        &mut finder,
    );
    assert!(finder.commands > 50, "parser found too few commands");
    assert!(
        finder.hits.is_empty(),
        "take tauri::Webview (label check) or use get_window: {:#?}",
        finder.hits
    );
}

#[test]
fn the_finder_sees_every_forbidden_form() {
    let mut finder = Finder::default();
    finder.visit_file(&syn::parse_quote! {
        #[tauri::command]
        async fn a(window: tauri::Window) {}
        #[tauri::command]
        fn b(w: tauri::WebviewWindow) {}
        fn c(app: tauri::AppHandle) { app.get_webview_window("main"); }
        #[tauri::command]
        fn d(webview: tauri::Webview) { let label = preview_label(&id); }
        #[tauri::command]
        fn fine(webview: tauri::Webview) { files_main_only(&webview)?; }
    });
    assert_eq!(finder.hits.len(), 4, "{:?}", finder.hits);
}

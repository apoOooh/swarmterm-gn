// The console process has no Tauri runtime. It must use the GUI's local-data
// identifier, including the edition overlay. A bare debug build is isolated.
fn main() {
    println!("cargo:rerun-if-env-changed=TAURI_CONFIG");
    let read = |file: &str| {
        println!("cargo:rerun-if-changed=../{file}");
        std::fs::read_to_string(format!("../{file}")).ok()
    };
    let mut config = read("tauri.conf.json").expect("tauri.conf.json");
    for patch in [
        read("tauri.windows.conf.json"),
        read("tauri.dev-instance.conf.json").filter(|_| cfg!(debug_assertions)),
        std::env::var("TAURI_CONFIG").ok(),
    ]
    .into_iter()
    .flatten()
    {
        if identifier(&patch).is_some() {
            config = patch;
        }
    }
    let id = identifier(&config).expect("Swarmterm app identifier");
    println!("cargo:rustc-env=SWARMTERM_APP_IDENTIFIER={id}");
}

fn identifier(config: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(config).ok()?;
    Some(v["identifier"].as_str()?.to_owned())
}

#[cfg(windows)]
fn main() {
    std::process::exit(swarmterm_task::run_cli());
}

#[cfg(not(windows))]
fn main() {
    eprintln!("Swarmterm tasks require Windows x64");
    std::process::exit(1);
}

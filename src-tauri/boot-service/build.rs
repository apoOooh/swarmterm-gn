// This program runs as LocalSystem. Import every DLL from System32 only, and
// bring the C runtime along: it may be missing there, and a copy next to the
// file must never be picked up instead.
fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() != Ok("msvc") {
        return;
    }
    for arg in [
        "/DEPENDENTLOADFLAG:0x800",
        "/NODEFAULTLIB:msvcrt.lib",
        "/NODEFAULTLIB:vcruntime.lib",
        "/DEFAULTLIB:libcmt.lib",
        "/DEFAULTLIB:libvcruntime.lib",
        "/DEFAULTLIB:libucrt.lib",
        "/NODEFAULTLIB:ucrt.lib",
    ] {
        println!("cargo:rustc-link-arg-bins={arg}");
    }
}

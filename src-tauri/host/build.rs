// The worker before sign-in starts this program in Windows' service session
// with the owner's limited token. There the Visual C++ runtime DLL was not
// found on a Windows without that redistributable (exit 0xc0000135), while the
// same file ran on the owner's desktop. Bring the runtime along, as the boot
// service does, so no machine needs to have it.
fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() != Ok("msvc") {
        return;
    }
    for arg in [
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

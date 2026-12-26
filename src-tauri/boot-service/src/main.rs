//! Remote before sign-in, the part that has to start with Windows
//! (docs/remote-before-login.md). Installed once with administrator rights
//! under Program Files. As LocalSystem it does one thing: log its owner on
//! without a password, take the administrator rights away and start the
//! owner's own Swarmterm. It has no network, no pipe and no user interface.
//! The one file of the owner it opens is Swarmterm itself, with the owner's
//! rights, to see that it knows this service.
#![cfg_attr(not(windows), allow(unused))]
#[cfg(windows)]
mod launch;
#[cfg(windows)]
mod log;
#[cfg(windows)]
mod service;
#[cfg(windows)]
mod setup;
#[cfg(windows)]
mod token;
#[cfg(windows)]
mod win;

#[cfg(windows)]
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let result = match args[..] {
        [] => service::run(),
        ["install", owner, app] => setup::install(owner, app),
        ["remove", owner] => setup::remove(owner),
        _ => {
            eprintln!(
                "Used by RemoteBoot.ps1: install <owner id> <swarmterm.exe> | remove <owner id>"
            );
            std::process::exit(2);
        }
    };
    if let Err(why) = result {
        eprintln!("{why}");
        // Windows' own code: the script runs this in another console and
        // sees nothing else.
        std::process::exit(i32::try_from(why.1).unwrap_or(1).max(1));
    }
}

#[cfg(not(windows))]
fn main() {}

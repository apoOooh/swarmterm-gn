//! Settings uses the same setup and rollback as the standalone script.
//! The webview chooses an operation only. No shell text, paths or script
//! files in a writable temp directory cross the trust boundary.
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;

const SCRIPT: &str = include_str!("../../../scripts/remote-boot/RemoteBoot.ps1");
const FAILED: &str =
    "Windows could not manage Remote before sign-in. Check the installation and try again.";
const TIMEOUT: &str = "Windows took too long. Review the current setup before trying again.";
static BUSY: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

// Run the embedded source from a private pipe. Keep PowerShell output,
// exceptions and setup paths out of the webview, including on failure.
const DRIVER: &str = r#"
$ErrorActionPreference = 'Stop'
$env:PSModulePath = $PSHOME + '\Modules'
try {
    $source = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.Encoding]::UTF8).ReadToEnd()
    $setup = [scriptblock]::Create($source)
    $params = @{ InstallDirectory = $env:SWARMTERM_SETUP_DIRECTORY; FromSettings = $true }
    if ($env:SWARMTERM_SETUP_MODE -ne 'Status') {
        $disable = $env:SWARMTERM_SETUP_MODE -eq 'Disable'
        & $setup @params -Mode $env:SWARMTERM_SETUP_MODE -ConfirmDisable:$disable *> $null
    }
    $state = & $setup @params -Mode Status
    [Console]::Out.Write(($state | ConvertTo-Json -Compress))
} catch {
    switch -Wildcard ($_.Exception.Message) {
        '*did not grant*' { exit 10 }
        '*Only a local account*' { exit 11 }
        '*Pair a phone*' { exit 12 }
        '*neither codex.exe*' { exit 13 }
        '*did not save the copy*' { exit 14 }
        '*network logon*' { exit 15 }
        '*gave no answer*' { exit 16 }
        '*worker still runs*' { exit 17 }
        '*Missing*' { exit 18 }
        '*Node 24*' { exit 18 }
        '*node.exe*' { exit 18 }
        '*Not set up*' { exit 19 }
        '*Installing the service failed*' { exit 20 }
        '*Removing the service failed*' { exit 21 }
    }
    exit 1
}
"#;

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Status {
    installed: bool,
    enabled: bool,
    running: bool,
    ready: Option<bool>,
    message: String,
}

fn action(name: &str, permitted: bool) -> Result<&'static str, &'static str> {
    match name {
        "status" => Ok("Status"),
        "disable" => Ok("Disable"),
        "enable" | "check" if !permitted => {
            Err("Remote control is disabled by administrator policy.")
        }
        "enable" => Ok("Install"),
        "check" => Ok("Check"),
        _ => Err("Unknown Remote before sign-in action."),
    }
}

fn failure(code: Option<i32>) -> &'static str {
    match code {
        Some(10) => "Windows did not grant administrator approval. Try again on this PC.",
        Some(11) => "Remote before sign-in requires a local Windows account.",
        Some(12) => "Pair a phone first.",
        Some(13) => "Install Claude Code or Codex on PATH and restart Swarmterm.",
        Some(14) => "Swarmterm could not save the pairing. Check that Remote is on and paired.",
        Some(15) => "Windows policy prevents this account from logging on over the network.",
        Some(16) => "The background check did not answer. Check the service and try again.",
        Some(17) => "The background worker is still running. Try disabling again in a minute.",
        Some(18) => "Required files are missing or outdated. Reinstall Swarmterm.",
        Some(19) => "Enable Remote before sign-in before running Check.",
        Some(20) => "Windows could not install the service. Check the local account and administrator approval.",
        Some(21) => "Windows could not remove the service. Sign in as its owner and try again.",
        _ => FAILED,
    }
}

fn system_powershell() -> Result<PathBuf, &'static str> {
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;
    let mut buffer = vec![0u16; 32768];
    // SAFETY: the buffer has room for the declared number of UTF-16 units.
    let len = unsafe { GetSystemDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
    if len == 0 || len >= buffer.len() {
        return Err(FAILED);
    }
    Ok(PathBuf::from(std::ffi::OsString::from_wide(&buffer[..len]))
        .join(r"WindowsPowerShell\v1.0\powershell.exe"))
}

async fn run(
    mode: &str,
    directory: &Path,
    script: &str,
    limit: Duration,
) -> Result<Status, &'static str> {
    let exe = system_powershell()?;
    let home = exe.parent().ok_or(FAILED)?;
    let mut child = crate::terminal_env::tokio_command(&exe)
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            DRIVER,
        ])
        .current_dir(home)
        .env("PSModulePath", home.join("Modules"))
        .env("SWARMTERM_SETUP_DIRECTORY", directory)
        .env("SWARMTERM_SETUP_MODE", mode)
        .creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| FAILED)?;
    let output = tokio::time::timeout(limit, async move {
        let mut input = child.stdin.take().ok_or(FAILED)?;
        input
            .write_all(script.as_bytes())
            .await
            .map_err(|_| FAILED)?;
        drop(input);
        child.wait_with_output().await.map_err(|_| FAILED)
    })
    .await
    .map_err(|_| TIMEOUT)??;
    if !output.status.success() {
        return Err(failure(output.status.code()));
    }
    serde_json::from_slice(&output.stdout).map_err(|_| FAILED)
}

async fn invoke(mode: &str, directory: &Path, script: &str) -> Result<Status, &'static str> {
    // Includes UAC and rollback time, the pairing copy (90s), service
    // startup (20s) and the check (150s). A read never waits for these.
    let seconds = match mode {
        "Status" => 30,
        "Install" => 540,
        "Disable" => 240,
        "Check" => 200,
        _ => return Err(FAILED),
    };
    run(mode, directory, script, Duration::from_secs(seconds)).await
}

pub(crate) async fn manage(name: &str, permitted: bool) -> Result<serde_json::Value, String> {
    let mode = action(name, permitted)?;
    let _guard = BUSY
        .try_lock()
        .map_err(|_| "A setup operation is already in progress.")?;
    if mode != "Status" && super::life::elevated() {
        return Err("Open Swarmterm without administrator rights to manage this setting.".into());
    }
    let exe = std::env::current_exe().map_err(|_| FAILED)?;
    if !exe
        .file_name()
        .is_some_and(|n| n.eq_ignore_ascii_case(std::ffi::OsStr::new("swarmterm.exe")))
    {
        return Err("Open the installed Swarmterm application to manage this setting.".into());
    }
    let mut state = invoke(mode, exe.parent().ok_or(FAILED)?, SCRIPT).await?;
    if !permitted && state.installed {
        state.ready = Some(false);
        state.message = "Remote control is disabled by administrator policy.".into();
    }
    serde_json::to_value(state).map_err(|_| FAILED.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn management_is_closed_to_other_actions_and_keeps_cleanup_available() {
        for name in [
            "Plan",
            "Install",
            "Rehearse",
            "enable; whoami",
            "check -Node x",
            "",
        ] {
            assert!(action(name, true).is_err());
        }
        for name in ["enable", "check"] {
            assert!(action(name, false).is_err());
        }
        assert_eq!(action("status", false).unwrap(), "Status");
        assert_eq!(action("disable", false).unwrap(), "Disable");
    }

    #[tokio::test]
    async fn management_uses_inbox_powershell_and_keeps_paths_out_of_code() {
        let path = Path::new(r"C:\Apps\O'Brien & $(throw 42) [x]");
        // A harmless stand-in for the embedded script. No service, registry or UAC.
        let stub = r#"
param($Mode, $InstallDirectory, [switch]$FromSettings, [switch]$ConfirmDisable)
if (!$FromSettings -or $InstallDirectory -cne 'C:\Apps\O''Brien & $(throw 42) [x]') { throw 'arguments' }
if ($PSVersionTable.PSVersion.Major -ne 5) { throw 'wrong shell' }
if ($Mode -eq 'Disable') {
    if (!$ConfirmDisable) { throw 'no confirmation' }
    $env:BOOT_TEST_DISABLED = 'yes'
    'ignored output'
    return
}
if ($Mode -ne 'Status') { throw 'private path and account' }
@{ installed = $false; enabled = $false; running = $false; ready = $null; message = $env:BOOT_TEST_DISABLED }
"#;
        let result = invoke("Disable", path, stub).await.unwrap();
        assert_eq!(result.message, "yes");
        assert_eq!(result.ready, None);
        let error = invoke("Install", path, stub).await.unwrap_err();
        assert!(!error.contains("private"));
    }

    #[tokio::test]
    async fn management_embedded_status_is_off_and_read_only_in_a_fresh_profile() {
        let root = tempfile::tempdir().unwrap();
        // Exercise the embedded Status entrypoint through Windows PowerShell
        // with only its service, registry and profile lookups replaced.
        let script = SCRIPT
            .replace(
                "[Environment]::GetFolderPath('LocalApplicationData')",
                "$InstallDirectory",
            )
            .replace(
                "Set-StrictMode -Version Latest",
                "function Get-Service {}
function Get-ItemProperty {}
Set-StrictMode -Version Latest",
            );
        let off = invoke("Status", root.path(), &script).await.unwrap();
        assert!(!off.installed && !off.enabled && !off.running);
        assert_eq!(off.ready, None);
        assert!(root.path().read_dir().unwrap().next().is_none());
    }

    #[tokio::test]
    async fn management_timeout_ends_the_child() {
        let result = run(
            "Status",
            Path::new(r"C:\Swarmterm"),
            "Start-Sleep -Seconds 30",
            Duration::from_secs(2),
        )
        .await;
        assert_eq!(result.unwrap_err(), TIMEOUT);
    }
}

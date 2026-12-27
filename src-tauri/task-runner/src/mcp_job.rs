//! Private desktop-to-console wire, version 1. The desktop performs
//! authorization. This process never accepts an MCP bearer or requests
//! privileges beyond those of the caller of the console executable.
use crate::{cli::Request, Kind, Priority};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    cell::Cell,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::{Path, PathBuf},
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE},
    System::Console::{GetStdHandle, SetStdHandle, STD_INPUT_HANDLE},
};

const MAX_REQUEST: u64 = 32768;
const BAD: &str = "invalid task request";

/// Send exactly one JSON object then EOF. No identifiers may be supplied by
/// the agent. The desktop binds these values when it prepares the approval.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct McpJob {
    pub version: u32,
    pub queue_id: String,
    pub context_id: String,
    pub kind: Kind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub command: String,
    pub cwd: PathBuf,
    pub max_run_minutes: u32,
    pub wait_minutes: u32,
    pub priority: Priority,
    pub urgent: bool,
    pub no_rebalance: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum McpOutcome {
    Finished,
    TimedOut,
    Cancelled,
    Aborted,
    GaveUp,
    StartFailed,
    ExecutionFailed,
    Rejected,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(
    deny_unknown_fields,
    tag = "event",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum McpFrame {
    Registered {
        version: u32,
        queue_id: String,
        id: String,
        pid: u32,
    },
    Complete {
        version: u32,
        outcome: McpOutcome,
        exit_code: i32,
    },
}

fn frame(frame: McpFrame) -> Result<(), String> {
    let mut line = serde_json::to_vec(&frame).map_err(|_| BAD)?;
    if line.len() > 512 {
        return Err(BAD.into());
    }
    line.push(b'\n');
    let mut output = io::stdout().lock();
    output
        .write_all(&line)
        .and_then(|_| output.flush())
        .map_err(|_| "task channel closed".into())
}

#[repr(C)]
#[derive(Default)]
struct FileIdentity {
    volume: u64,
    id: [u8; 16],
}

#[link(name = "kernel32")]
extern "system" {
    fn GetFileInformationByHandleEx(
        file: HANDLE,
        class: u32,
        data: *mut FileIdentity,
        size: u32,
    ) -> i32;
}

fn directory(cwd: &Path) -> Result<(File, FileIdentity), String> {
    if !cwd.is_absolute()
        || cwd
            .to_str()
            .is_none_or(|s| s.starts_with('\\') || !printable(s))
    {
        return Err(BAD.into());
    }
    for p in cwd.ancestors() {
        let meta = fs::symlink_metadata(p).map_err(|_| BAD)?;
        if !meta.is_dir() || meta.file_attributes() & 0x400 != 0 {
            return Err(BAD.into());
        }
    }
    // No delete sharing. Pin this particular directory from validation until
    // the approved command has finished. Never follow a final reparse point.
    let dir = OpenOptions::new()
        .access_mode(0x80)
        .share_mode(3)
        .custom_flags(0x02000000 | 0x00200000)
        .open(cwd)
        .map_err(|_| BAD)?;
    if dir.metadata().map_err(|_| BAD)?.file_attributes() & 0x400 != 0
        || dunce::canonicalize(cwd).map_err(|_| BAD)? != cwd
    {
        return Err(BAD.into());
    }
    let mut id = FileIdentity::default();
    // SAFETY: FileIdInfo (18) writes a FILE_ID_INFO to an aligned, sized
    // buffer and the directory handle stays open throughout the query.
    if unsafe {
        GetFileInformationByHandleEx(
            dir.as_raw_handle(),
            18,
            &mut id,
            size_of::<FileIdentity>() as u32,
        )
    } == 0
    {
        return Err(BAD.into());
    }
    Ok((dir, id))
}

fn bind(cwd: &Path) -> Result<(File, String), String> {
    let (handle, file) = directory(cwd)?;
    let root = crate::location()?;
    let mut digest = Sha256::new();
    digest.update(b"swarmterm-task-approval-v1");
    digest.update(crate::queue_id()?);
    digest.update(file.volume.to_le_bytes());
    digest.update(file.id);
    digest.update(cwd.to_str().ok_or(BAD)?.as_bytes());
    for name in ["policy.json", "workspace-v1.json"] {
        let path = root.join(name);
        for p in path.ancestors() {
            crate::queue::reject_link(p)?;
        }
        digest.update(name);
        let mut data = Vec::new();
        match File::open(path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => digest.update([0]),
            Err(_) => return Err(BAD.into()),
            Ok(f) => {
                f.take(65537).read_to_end(&mut data).map_err(|_| BAD)?;
                if data.len() > 65536 {
                    return Err(BAD.into());
                }
                digest.update([1]);
                digest.update((data.len() as u64).to_le_bytes());
                digest.update(data);
            }
        }
    }
    Ok((handle, format!("{:x}", digest.finalize())))
}

/// Capture before review. Revalidate before creating the runner and send
/// the ORIGINAL value with the approved request.
pub fn mcp_context(cwd: &Path) -> Result<String, String> {
    bind(cwd).map(|(_, key)| key)
}

fn printable(s: &str) -> bool {
    !s.chars().any(|c| {
        c.is_control()
            || (c.is_whitespace() && c != ' ')
            || matches!(c as u32,
    0xad|0x34f|0x600..=0x605|0x61c|0x6dd|0x70f|0x890..=0x891|0x8e2|0x115f..=0x1160|
    0x17b4..=0x17b5|0x180b..=0x180f|0x200b..=0x200f|0x2028..=0x202e|0x2060..=0x206f|
    0x2800|0x3164|0xfe00..=0xfe0f|0xfeff|0xffa0|0xfff0..=0xfffb|0x110bd|0x110cd|
    0x13430..=0x13455|0x1bca0..=0x1bca3|0x1d173..=0x1d17a|0xe0000..=0xe0fff)
    })
}
pub fn valid_mcp_command(command: &str) -> bool {
    !command.trim().is_empty() && command.len() <= 4096 && printable(command)
}

pub(crate) struct Session {
    _dir: File,
    context: String,
    queue: String,
    registered: Cell<bool>,
}
impl Session {
    pub fn verify(&self, cwd: &Path) -> Result<(), String> {
        if self.context != mcp_context(cwd)? || self.queue != crate::queue_id()? {
            return Err(BAD.into());
        }
        Ok(())
    }
    pub fn register(&self, id: &str) -> Result<(), String> {
        self.registered.set(true);
        frame(McpFrame::Registered {
            version: 1,
            queue_id: self.queue.clone(),
            id: id.to_owned(),
            pid: std::process::id(),
        })
    }
}

fn receive() -> Result<(Session, Request), String> {
    // A caller which never closes its write end cannot hold a runner
    // indefinitely. This is the dedicated one-shot console process.
    let (writer, reader) = std::sync::mpsc::sync_channel(1);
    std::thread::Builder::new()
        .name("task-request".into())
        .spawn(move || {
            let mut data = Vec::new();
            if io::stdin()
                .lock()
                .take(MAX_REQUEST + 1)
                .read_to_end(&mut data)
                .is_ok()
            {
                let _ = writer.send(data);
            }
        })
        .map_err(|_| BAD)?;
    let data = reader
        .recv_timeout(std::time::Duration::from_secs(10))
        .map_err(|_| BAD)?;
    // Detach stdin after EOF. No subsequent code reads standard input.
    unsafe {
        let input = GetStdHandle(STD_INPUT_HANDLE);
        if !input.is_null()
            && input != INVALID_HANDLE_VALUE
            && SetStdHandle(STD_INPUT_HANDLE, std::ptr::null_mut()) != 0
        {
            CloseHandle(input);
        }
    }
    if data.len() as u64 > MAX_REQUEST {
        return Err(BAD.into());
    }
    let task: McpJob = serde_json::from_slice(&data).map_err(|_| BAD)?;
    if task.version != 1
        || task
            .title
            .as_deref()
            .is_some_and(|s| !crate::capture::valid_title(s))
        || !valid_mcp_command(&task.command)
        || !(1..=120).contains(&task.max_run_minutes)
        || !(1..=360).contains(&task.wait_minutes)
        || task.queue_id != crate::queue_id()?
    {
        return Err(BAD.into());
    }
    crate::queue::check_console_identity()?;
    let (handle, context) = bind(&task.cwd)?;
    if context != task.context_id {
        return Err(BAD.into());
    }
    Ok((
        Session {
            _dir: handle,
            context,
            queue: task.queue_id,
            registered: Cell::new(false),
        },
        Request {
            title: task.title,
            min_cores: None,
            restartable: false,
            share_command: false,
            log_file: None,
            capture_output: std::env::var("SWARMTERM_TASK_CAPTURE_OUTPUT").as_deref() == Ok("1"),
            kind: task.kind,
            run: task.command,
            cwd: task.cwd,
            max: task.max_run_minutes,
            wait: task.wait_minutes,
            priority: task.priority,
            no_rebalance: task.no_rebalance,
            urgent: task.urgent,
        },
    ))
}

pub(crate) fn run() -> i32 {
    let (outcome, exit_code) = match receive() {
        Err(_) => (McpOutcome::Rejected, 1),
        Ok((session, request)) => crate::queue::run_mcp(request, &session).unwrap_or_else(|_| {
            if session.registered.get() {
                (McpOutcome::StartFailed, 1)
            } else {
                (McpOutcome::Rejected, 1)
            }
        }),
    };
    let _ = frame(McpFrame::Complete {
        version: 1,
        outcome,
        exit_code,
    });
    exit_code
}

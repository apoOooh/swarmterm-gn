//! The `swarmterm --hook` command: Claude Code runs it from its hook config on
//! every lifecycle event and pipes the event JSON to stdin. We forward a
//! *signal* (working / blocked / idle / forget) to the running Swarmterm over
//! the loopback MCP port so the pane's agent state comes from Claude itself
//! instead of the screen-scrape heuristics in `lib/agent-state`.
//!
//! Why hooks beat scraping for Claude Code: the scraper infers "done" and
//! "blocked" from screen text and needs debounce to avoid false positives;
//! `Stop`, `PermissionRequest`, and `Notification` are exact edges with no
//! heuristics. Hooks do NOT replace the scraper — `Stop` never fires on a user
//! interrupt (Esc), so hook authority expires (per-signal TTLs in S5.3) and the
//! scraper fills the gaps.
//!
//! Two hard contracts of this CLI, both because Claude Code interprets a hook
//! process's exit code and stdout:
//! - **Always exit 0.** Exit 2 on `Stop` blocks Claude from stopping; any
//!   non-zero exit is a visible warning in the Claude Code UI. A failed POST is
//!   *our* problem, never Claude's.
//! - **Never print to stdout** — with three exceptions. On `PermissionRequest`
//!   stdout is parsed as a permission *decision*; on other events it is shown
//!   to the user or fed back as context. The first exception (SWA-58) is
//!   `UserPromptSubmit` while the app answers `{"voice":true}` (Settings →
//!   Voice "Allow excerpts"): then exactly one JSON object with
//!   `additionalContext` = `speech_text::VOICE_INSTRUCTION` is printed, a
//!   fixed string, never anything from the payload or the network.
//!   The second (SWA-113) is a main-session `PostToolUse` while the app
//!   answers `{"wrapUp":{"dir":…}}` for an armed account-pool notice: then
//!   exactly one JSON object with `additionalContext` =
//!   `pool_wrapup::WRAP_UP_INSTRUCTION` is printed, with only the handoff
//!   folder filled in — and only after `valid_wrap_up_dir` proved it is the
//!   local `…\handoffs\<this session>` folder.
//!   Third, SessionStart may receive fixed queue and image-sharing guidance.
//!
//! `--codex-session-hook` (SWA-71) is the same CLI for Codex: its
//! `UserPromptSubmit`/`Stop`/`Interrupt` hooks carry `turn_id`, which plays
//! the role of `prompt_id`, under the same two contracts.
//!
//! Only lifecycle names and identifiers cross the loopback port: the session
//! id, and (SWA-58) Claude's `prompt_id` or Codex's `turn_id`. `last_assistant_message` is read
//! into this process for one reason — to send its length and SHA-256
//! (`Fingerprint`), never the text — so the app can tell whether the row it
//! reads from the transcript is the one this Stop saw. Prompt text and
//! `transcript_path` are never read into a struct.
//!
//! Media paths (user decision 2026-11-11, `docs/decisions.md`): on
//! `PostToolUse` of `Read`/`Write` the CLI reads ONE field of the tool input,
//! `file_path`, and forwards it only when it is an absolute local path
//! (at most `MAX_MEDIA_PATH` chars) with an image/video extension
//! (`files::media::MEDIA_EXTENSIONS`), so images an agent or its subagents
//! open reach the Media gallery although the screen never shows them. With
//! every PostToolUse goes the agent's current `cwd` (same bounds), kept in
//! memory per pane so relative names printed on screen resolve where the
//! agent works. Every other tool-input field (file content, commands) and
//! `tool_response` are skipped by the deserialiser without being stored; no
//! other tool's input is used. File content never crosses the port. A nested
//! `claude` inside the pane posts with the pane's bearer; its media and cwd
//! count for the pane too (decision 2026-11-11).
//!
//! Choice dialogs (SWA-107): on `PermissionRequest` for `AskUserQuestion`
//! the CLI keeps only the dialog's shape — per question the number of
//! options and `multiSelect` (`ChoiceQuestion`) — so the renderer can tell
//! the free-text row (numbered `options + 1`) from an option without
//! reading its content. Question and option texts are never stored.

pub mod adopt;
pub mod claude_version;
pub mod codex;
pub mod codex_statusline;
pub mod install;
pub mod limit;
pub mod post;

/// What a hook event means for the pane's agent state. `Forget` = drop hook
/// authority (SessionStart/SessionEnd) so the screen-scraper resumes alone:
/// a fresh session has no history worth trusting, and after SessionEnd the
/// pane is a plain shell until the next `claude` launch.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Signal {
    Working,
    Blocked,
    Idle,
    Forget,
    /// SWA-110: a subagent started / stopped in this pane. No agent state of
    /// its own: `/hook` turns these into `agent:subagent`, never `agent:hook`,
    /// so a queued subscription switch can wait for running subagents.
    SubagentStart,
    SubagentStop,
}

/// Lifecycle names and identifiers. Everything else (prompt, tool_input,
/// cwd, transcript_path) is deliberately never deserialised — it must not
/// leave the pane. `#[serde(default)]` keeps `{}` and missing fields
/// parseable so an unknown-shaped payload degrades to "no signal" rather
/// than an error.
#[derive(Debug, Default, serde::Deserialize)]
pub struct HookInput {
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub hook_event_name: String,
    #[serde(default)]
    pub notification_type: Option<String>,
    /// SessionStart: `startup`, `resume`, `clear` or `compact`. Only compared.
    #[serde(default, deserialize_with = "lenient_string")]
    pub source: Option<String>,
    /// SWA-58: the turn this event belongs to (Claude Code 2.1+).
    #[serde(default)]
    pub prompt_id: Option<String>,
    /// SWA-71: Codex's name for the same thing (0.163+, UUIDv7).
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub stop_hook_active: Option<bool>,
    /// Only ever fingerprinted, see the module doc. Never sent, never logged.
    #[serde(default)]
    pub last_assistant_message: Option<String>,
    /// PostToolUse: which tool ran (only `Read`/`Write` are acted on).
    #[serde(default, deserialize_with = "lenient_string")]
    pub tool_name: Option<String>,
    /// PostToolUse: `file_path` only, see [`ToolInput`].
    #[serde(default)]
    pub tool_input: ToolInput,
    /// The agent's current directory (not the pane's spawn cwd).
    #[serde(default, deserialize_with = "lenient_string")]
    pub cwd: Option<String>,
    /// SWA-88: UserPromptSubmit's prompt. Only ever fingerprinted, like
    /// `last_assistant_message`: never sent, never logged.
    #[serde(default)]
    pub prompt: Option<String>,
    /// SWA-114: StopFailure's error class (`rate_limit`, `server_error`, …).
    #[serde(default, deserialize_with = "lenient_string")]
    pub error: Option<String>,
    /// SWA-114: StopFailure's detail text. Like `last_assistant_message`
    /// only classified (`limit::limit_from_input`), never sent or logged.
    #[serde(default, deserialize_with = "lenient_string")]
    pub error_details: Option<String>,
    /// SWA-113: set on tool calls of a subagent (Claude Code 2.1+). Only its
    /// presence is used — a subagent's PostToolUse must not take the
    /// wrap-up notice meant for the main session. Never stored or forwarded.
    #[serde(default)]
    pub agent_id: Option<serde::de::IgnoredAny>,
}

/// The one tool-input field we look at. Deserialised by hand so every other
/// key (a Write's `content`, a Bash `command`) is skipped as `IgnoredAny`
/// and never buffered, and so a non-object or a non-string `file_path` (an
/// MCP tool's own shape) degrades to "no path" instead of failing the parse
/// that the status signal depends on.
#[derive(Debug, Default)]
pub struct ToolInput {
    pub file_path: Option<String>,
    /// SWA-107: AskUserQuestion's questions, reduced to their shape.
    pub questions: Option<Vec<ChoiceQuestion>>,
}

impl<'de> serde::Deserialize<'de> for ToolInput {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = ToolInput;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("any value")
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<ToolInput, A::Error> {
                let mut out = ToolInput::default();
                while let Some(key) = map.next_key::<std::borrow::Cow<'de, str>>()? {
                    if key == "file_path" && out.file_path.is_none() {
                        out.file_path = map.next_value::<MaybeString>()?.0;
                    } else if key == "questions" && out.questions.is_none() {
                        out.questions = map.next_value::<QuestionShapes>()?.0;
                    } else {
                        map.next_value::<serde::de::IgnoredAny>()?;
                    }
                }
                Ok(out)
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> Result<ToolInput, A::Error> {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(ToolInput::default())
            }
            fn visit_bool<E>(self, _: bool) -> Result<ToolInput, E> {
                Ok(ToolInput::default())
            }
            fn visit_i64<E>(self, _: i64) -> Result<ToolInput, E> {
                Ok(ToolInput::default())
            }
            fn visit_u64<E>(self, _: u64) -> Result<ToolInput, E> {
                Ok(ToolInput::default())
            }
            fn visit_f64<E>(self, _: f64) -> Result<ToolInput, E> {
                Ok(ToolInput::default())
            }
            fn visit_str<E>(self, _: &str) -> Result<ToolInput, E> {
                Ok(ToolInput::default())
            }
            fn visit_unit<E>(self) -> Result<ToolInput, E> {
                Ok(ToolInput::default())
            }
        }
        d.deserialize_any(V)
    }
}

/// A string, or `None` for any other JSON value (skipped, not buffered).
struct MaybeString(Option<String>);

impl<'de> serde::Deserialize<'de> for MaybeString {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = MaybeString;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("any value")
            }
            fn visit_str<E>(self, v: &str) -> Result<MaybeString, E> {
                Ok(MaybeString(Some(v.to_owned())))
            }
            fn visit_string<E>(self, v: String) -> Result<MaybeString, E> {
                Ok(MaybeString(Some(v)))
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<MaybeString, A::Error> {
                while map
                    .next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?
                    .is_some()
                {}
                Ok(MaybeString(None))
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> Result<MaybeString, A::Error> {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(MaybeString(None))
            }
            fn visit_bool<E>(self, _: bool) -> Result<MaybeString, E> {
                Ok(MaybeString(None))
            }
            fn visit_i64<E>(self, _: i64) -> Result<MaybeString, E> {
                Ok(MaybeString(None))
            }
            fn visit_u64<E>(self, _: u64) -> Result<MaybeString, E> {
                Ok(MaybeString(None))
            }
            fn visit_f64<E>(self, _: f64) -> Result<MaybeString, E> {
                Ok(MaybeString(None))
            }
            fn visit_unit<E>(self) -> Result<MaybeString, E> {
                Ok(MaybeString(None))
            }
        }
        d.deserialize_any(V)
    }
}

fn lenient_string<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    <MaybeString as serde::Deserialize>::deserialize(d).map(|m| m.0)
}

/// SWA-107: one question of an AskUserQuestion dialog, reduced to what the
/// renderer needs to find the free-text row: how many options it lists (the
/// free-text row is numbered `options + 1`) and whether it is multi-select.
/// Question, header and option texts are skipped by the deserialiser and
/// never leave the pane.
///
/// Unknown keys are ignored (not refused like the rest of `HookBody`): a
/// newer CLI adding a field must not cost the pane its blocked signal, and
/// only the two known fields are ever re-serialised to the renderer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChoiceQuestion {
    pub options: u8,
    pub multi_select: bool,
}

/// Bounds of a dialog we act on. AskUserQuestion allows 1–4 questions with
/// 2–4 options; a wider band tolerates schema drift, anything beyond it is
/// not the dialog we know and yields no choice (old screen rule applies).
const MAX_QUESTIONS: usize = 8;
const MAX_OPTIONS: u8 = 9;

/// Whether a choice shape is one the renderer may act on (CLI and server).
pub fn valid_choice(qs: &[ChoiceQuestion]) -> bool {
    !qs.is_empty()
        && qs.len() <= MAX_QUESTIONS
        && qs.iter().all(|q| (1..=MAX_OPTIONS).contains(&q.options))
}

/// The dialog shape of a PermissionRequest for AskUserQuestion (Claude Code
/// fires it when the dialog opens, spike 2026-11-18), else `None`.
pub fn choice_from_input(input: &HookInput) -> Option<Vec<ChoiceQuestion>> {
    if input.hook_event_name != "PermissionRequest" {
        return None;
    }
    // Any other permission request (Bash, Edit, ...) or a dialog shape we do
    // not know sends an EMPTY choice: it ends a recorded shape, so a real
    // permission prompt is never matched against a stale dialog.
    if input.tool_name.as_deref() != Some("AskUserQuestion") {
        return Some(Vec::new());
    }
    Some(
        input
            .tool_input
            .questions
            .clone()
            .filter(|q| valid_choice(q))
            .unwrap_or_default(),
    )
}

/// `questions`: a list of objects; per object only the LENGTH of `options`
/// and the bool `multiSelect` are kept. Any other shape degrades to `None`
/// (no choice) instead of failing the parse the status signal depends on.
struct QuestionShapes(Option<Vec<ChoiceQuestion>>);

impl<'de> serde::Deserialize<'de> for QuestionShapes {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = QuestionShapes;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("any value")
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> Result<QuestionShapes, A::Error> {
                let mut out = Vec::new();
                let mut ok = true;
                while let Some(q) = seq.next_element::<QuestionShape>()? {
                    match q.0 {
                        Some(q) if ok && out.len() < MAX_QUESTIONS => out.push(q),
                        _ => ok = false,
                    }
                }
                Ok(QuestionShapes(ok.then_some(out)))
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<QuestionShapes, A::Error> {
                while map
                    .next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?
                    .is_some()
                {}
                Ok(QuestionShapes(None))
            }
            fn visit_str<E>(self, _: &str) -> Result<QuestionShapes, E> {
                Ok(QuestionShapes(None))
            }
            fn visit_bool<E>(self, _: bool) -> Result<QuestionShapes, E> {
                Ok(QuestionShapes(None))
            }
            fn visit_i64<E>(self, _: i64) -> Result<QuestionShapes, E> {
                Ok(QuestionShapes(None))
            }
            fn visit_u64<E>(self, _: u64) -> Result<QuestionShapes, E> {
                Ok(QuestionShapes(None))
            }
            fn visit_f64<E>(self, _: f64) -> Result<QuestionShapes, E> {
                Ok(QuestionShapes(None))
            }
            fn visit_unit<E>(self) -> Result<QuestionShapes, E> {
                Ok(QuestionShapes(None))
            }
        }
        d.deserialize_any(V)
    }
}

struct QuestionShape(Option<ChoiceQuestion>);

impl<'de> serde::Deserialize<'de> for QuestionShape {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = QuestionShape;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("any value")
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<QuestionShape, A::Error> {
                let mut options: Option<usize> = None;
                // Missing or non-bool = unknown layout: no shape (fail closed).
                let mut multi: Option<bool> = None;
                while let Some(key) = map.next_key::<std::borrow::Cow<'de, str>>()? {
                    if key == "options" && options.is_none() {
                        options = map.next_value::<SeqLen>()?.0;
                    } else if key == "multiSelect" && multi.is_none() {
                        multi = map.next_value::<MaybeBool>()?.0;
                    } else {
                        map.next_value::<serde::de::IgnoredAny>()?;
                    }
                }
                Ok(QuestionShape(options.zip(multi).and_then(|(n, multi)| {
                    u8::try_from(n).ok().map(|options| ChoiceQuestion {
                        options,
                        multi_select: multi,
                    })
                })))
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> Result<QuestionShape, A::Error> {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(QuestionShape(None))
            }
            fn visit_str<E>(self, _: &str) -> Result<QuestionShape, E> {
                Ok(QuestionShape(None))
            }
            fn visit_bool<E>(self, _: bool) -> Result<QuestionShape, E> {
                Ok(QuestionShape(None))
            }
            fn visit_i64<E>(self, _: i64) -> Result<QuestionShape, E> {
                Ok(QuestionShape(None))
            }
            fn visit_u64<E>(self, _: u64) -> Result<QuestionShape, E> {
                Ok(QuestionShape(None))
            }
            fn visit_f64<E>(self, _: f64) -> Result<QuestionShape, E> {
                Ok(QuestionShape(None))
            }
            fn visit_unit<E>(self) -> Result<QuestionShape, E> {
                Ok(QuestionShape(None))
            }
        }
        d.deserialize_any(V)
    }
}

/// Length of a JSON array (elements skipped), `None` for anything else.
struct SeqLen(Option<usize>);

impl<'de> serde::Deserialize<'de> for SeqLen {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = SeqLen;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("any value")
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> Result<SeqLen, A::Error> {
                let mut n = 0usize;
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {
                    n += 1;
                }
                Ok(SeqLen(Some(n)))
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<SeqLen, A::Error> {
                while map
                    .next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?
                    .is_some()
                {}
                Ok(SeqLen(None))
            }
            fn visit_str<E>(self, _: &str) -> Result<SeqLen, E> {
                Ok(SeqLen(None))
            }
            fn visit_bool<E>(self, _: bool) -> Result<SeqLen, E> {
                Ok(SeqLen(None))
            }
            fn visit_i64<E>(self, _: i64) -> Result<SeqLen, E> {
                Ok(SeqLen(None))
            }
            fn visit_u64<E>(self, _: u64) -> Result<SeqLen, E> {
                Ok(SeqLen(None))
            }
            fn visit_f64<E>(self, _: f64) -> Result<SeqLen, E> {
                Ok(SeqLen(None))
            }
            fn visit_unit<E>(self) -> Result<SeqLen, E> {
                Ok(SeqLen(None))
            }
        }
        d.deserialize_any(V)
    }
}

/// A bool, `None` for any other JSON value.
struct MaybeBool(Option<bool>);

impl<'de> serde::Deserialize<'de> for MaybeBool {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = MaybeBool;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("any value")
            }
            fn visit_bool<E>(self, v: bool) -> Result<MaybeBool, E> {
                Ok(MaybeBool(Some(v)))
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<MaybeBool, A::Error> {
                while map
                    .next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?
                    .is_some()
                {}
                Ok(MaybeBool(None))
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> Result<MaybeBool, A::Error> {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(MaybeBool(None))
            }
            fn visit_str<E>(self, _: &str) -> Result<MaybeBool, E> {
                Ok(MaybeBool(None))
            }
            fn visit_i64<E>(self, _: i64) -> Result<MaybeBool, E> {
                Ok(MaybeBool(None))
            }
            fn visit_u64<E>(self, _: u64) -> Result<MaybeBool, E> {
                Ok(MaybeBool(None))
            }
            fn visit_f64<E>(self, _: f64) -> Result<MaybeBool, E> {
                Ok(MaybeBool(None))
            }
            fn visit_unit<E>(self) -> Result<MaybeBool, E> {
                Ok(MaybeBool(None))
            }
        }
        d.deserialize_any(V)
    }
}

/// Longest media path or cwd the CLI forwards (and `/hook` accepts).
pub const MAX_MEDIA_PATH: usize = 1024;

/// Whether `p` is an absolute, bounded, local path, exactly as given (no
/// surrounding whitespace). UNC/network paths are refused: the app never
/// opens an SMB connection because of hook input.
fn absolute_bounded(p: &str) -> bool {
    !p.is_empty()
        && p.len() <= MAX_MEDIA_PATH
        && p.trim() == p
        && !p.contains(['\0', '\r', '\n'])
        && !crate::files::media::is_network_path(p)
        && std::path::Path::new(p).is_absolute()
}

/// Whether `path` passes the `/hook` media rule (shared by CLI and server).
pub fn valid_media_path(path: &str) -> bool {
    absolute_bounded(path) && crate::files::FileService::is_media_path(std::path::Path::new(path))
}

/// Whether `cwd` passes the `/hook` cwd rule (shared by CLI and server).
pub fn valid_cwd(cwd: &str) -> bool {
    absolute_bounded(cwd)
}

/// The media file a `Read`/`Write` tool call touched, if any (module doc).
pub fn media_from_input(input: &HookInput) -> Option<String> {
    if input.hook_event_name != "PostToolUse"
        || !matches!(input.tool_name.as_deref(), Some("Read" | "Write"))
    {
        return None;
    }
    input
        .tool_input
        .file_path
        .clone()
        .filter(|p| valid_media_path(p))
}

/// The agent's current directory, PostToolUse only (module doc).
pub fn cwd_from_input(input: &HookInput) -> Option<String> {
    if input.hook_event_name != "PostToolUse" {
        return None;
    }
    input.cwd.clone().filter(|c| valid_cwd(c))
}

/// Which edge of a turn a hook event is (SWA-58).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnEdge {
    Prompt,
    Stop,
    StopFailure,
    /// SWA-71: Codex's own Esc edge. Claude fires none (its Esc is proved
    /// from the transcript instead).
    Interrupt,
}

/// The turn identity of one agent hook event. Ids and a fingerprint only.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TurnMark {
    pub edge: TurnEdge,
    pub prompt_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<crate::voice::completion::Fingerprint>,
    /// `stop_hook_active`: a Stop hook sent Claude back to work.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub continued: bool,
    /// SWA-88: fingerprint of the prompt on a Prompt edge. A `/resubmit`
    /// must name the same one: a blocked prompt never reaches the
    /// transcript, so nothing else in the pane can know it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asked: Option<crate::voice::completion::Fingerprint>,
}

impl TurnMark {
    /// The mark for one Claude hook payload, or `None` when the event is not
    /// a turn edge or carries no valid prompt id (older CLI → status only).
    pub fn from_input(input: &HookInput) -> Option<Self> {
        let edge = match input.hook_event_name.as_str() {
            "UserPromptSubmit" => TurnEdge::Prompt,
            "Stop" => TurnEdge::Stop,
            "StopFailure" => TurnEdge::StopFailure,
            _ => return None,
        };
        Self::build(edge, input.prompt_id.as_deref(), input)
    }

    /// SWA-71: the same for a Codex payload. Codex anchors a turn on
    /// `turn_id` and reports Esc itself; it has no StopFailure.
    pub fn from_codex_input(input: &HookInput) -> Option<Self> {
        let edge = match input.hook_event_name.as_str() {
            "UserPromptSubmit" => TurnEdge::Prompt,
            "Stop" => TurnEdge::Stop,
            "Interrupt" => TurnEdge::Interrupt,
            _ => return None,
        };
        Self::build(edge, input.turn_id.as_deref(), input)
    }

    fn build(edge: TurnEdge, id: Option<&str>, input: &HookInput) -> Option<Self> {
        let prompt_id = id.filter(|id| crate::sessions::is_uuid(id))?.to_owned();
        let answer = (edge == TurnEdge::Stop)
            .then(|| {
                input
                    .last_assistant_message
                    .as_deref()
                    .map(crate::voice::completion::Fingerprint::of)
            })
            .flatten();
        Some(Self {
            edge,
            prompt_id,
            answer,
            continued: edge == TurnEdge::Stop && input.stop_hook_active == Some(true),
            asked: (edge == TurnEdge::Prompt)
                .then(|| {
                    input
                        .prompt
                        .as_deref()
                        .map(crate::voice::completion::Fingerprint::of)
                })
                .flatten()
                .filter(|f| f.is_valid()),
        })
    }

    pub fn is_valid(&self) -> bool {
        crate::sessions::is_uuid(&self.prompt_id)
            && self.answer.as_ref().is_none_or(|a| a.is_valid())
            && self.asked.as_ref().is_none_or(|a| a.is_valid())
    }
}

/// Payload of the `agent:hook` Tauri event (camelCase, lockstep with
/// `src/tauri/agent-state.ts::AgentHookEvent`).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentHookEvent {
    pub terminal_id: String,
    pub signal: Signal,
    pub at_ms: u64,
    /// SWA-107: set only on the PermissionRequest that opens an
    /// AskUserQuestion dialog (`valid_choice`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub choice: Option<Vec<ChoiceQuestion>>,
}

/// Payload of the `agent:subagent` Tauri event (SWA-110, camelCase, lockstep
/// with `src/tauri/agent-state.ts::AgentSubagentEvent`).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSubagentEvent {
    pub terminal_id: String,
    pub spawn_id: String,
    /// `start` | `stop`.
    pub edge: &'static str,
    pub at_ms: u64,
}

/// Only the provider's error class may leave the hook, never its raw detail.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AccountIssue {
    Login,
    Billing,
}

/// Body of `POST /hook`: a state enum, optional session identity and turn
/// mark, never conversation content — unknown fields are a 4xx. Session
/// metadata is validated against the live PTY.
#[derive(Debug, serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct HookBody {
    /// Claude also sends Forget at SessionEnd. Older senders omit this bit.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub session_start: bool,
    /// A main-session Claude start whose conversation has no turn yet
    /// (`source` = `startup` | `clear`; `resume` and `compact` continue one).
    /// An app older than this field rejects such a body (unknown field).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub fresh: bool,
    pub signal: Signal,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<SessionMetadata>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<TurnMark>,
    /// One absolute media file a Read/Write touched (`valid_media_path`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media: Option<String>,
    /// The agent's current directory (`valid_cwd`), PostToolUse only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// SWA-107: shape of an open AskUserQuestion dialog (`choice_from_input`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub choice: Option<Vec<ChoiceQuestion>>,
    /// SWA-114: a subscription window ran out (`limit::limit_from_input`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<limit::LimitHit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_issue: Option<AccountIssue>,
    /// SWA-113: identity of a main-session Claude `PostToolUse`, used ONLY
    /// to hand out an armed wrap-up notice. Kept apart from `session`, which
    /// stays `None` on PostToolUse: `agent:session`, the SWA-88 `tool_ran`
    /// and the Codex nested-agent check all depend on that.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_session: Option<SessionMetadata>,
}

#[derive(Debug, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionMetadata {
    pub agent_id: String,
    pub session_id: String,
    pub spawn_id: String,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSessionEvent {
    /// Main session prompt, distinct from a helper's PostToolUse signal.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub prompt: bool,
    pub terminal_id: String,
    pub spawn_id: String,
    pub agent_id: String,
    pub session_id: String,
    pub at_ms: u64,
    /// `HookBody::fresh`: this report proves the session has no turn yet.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub fresh: bool,
}

impl SessionMetadata {
    pub fn matches(&self, spawn_id: &str, agent_id: Option<&str>) -> bool {
        self.spawn_id == spawn_id
            && agent_id == Some(self.agent_id.as_str())
            && matches!(self.agent_id.as_str(), "claude-code" | "codex")
            && crate::sessions::is_uuid(&self.session_id)
    }
}

/// The hook-event → signal table. Exact, case-sensitive: Claude Code spells
/// events in PascalCase and `notification_type` in snake_case, and matching
/// loosely would only hide a rename behind a silently-wrong state. S5.2
/// registers exactly the events that return `Some` here — anything else must
/// stay `None` so the CLI never POSTs for it (PreToolUse fires on every tool
/// call and would be pure noise on the loopback port).
///
/// `Stop` → `Idle`, not "done": whether idle means *done* depends on whether
/// the user has looked at the pane since, which only the renderer knows.
pub fn signal_for(event: &str, notification_type: Option<&str>) -> Option<Signal> {
    match (event, notification_type) {
        ("UserPromptSubmit", _) => Some(Signal::Working),
        ("PermissionRequest", _) => Some(Signal::Blocked),
        ("Notification", Some("permission_prompt" | "elicitation_dialog")) => Some(Signal::Blocked),
        ("Notification", Some("idle_prompt")) => Some(Signal::Idle),
        ("Notification", _) => None,
        ("PostToolUse", _) => Some(Signal::Working),
        ("Stop" | "StopFailure", _) => Some(Signal::Idle),
        ("SessionStart" | "SessionEnd", _) => Some(Signal::Forget),
        ("SubagentStart", _) => Some(Signal::SubagentStart),
        ("SubagentStop", _) => Some(Signal::SubagentStop),
        _ => None,
    }
}

/// SWA-71: the Codex table, exactly the events `codex::EVENTS` registers.
/// SessionStart keeps its pre-71 meaning (drop authority, capture the
/// session); the turn edges now carry state like Claude's do.
pub fn codex_signal_for(event: &str) -> Option<Signal> {
    match event {
        "SessionStart" => Some(Signal::Forget),
        "UserPromptSubmit" => Some(Signal::Working),
        "Stop" | "Interrupt" => Some(Signal::Idle),
        _ => None,
    }
}

/// Parse the raw stdin JSON into a signal. Garbage, empty input, or a wrong
/// field type all yield `None` — never an error — because the only caller is
/// the CLI, whose contract is "exit 0, print nothing" no matter what.
pub fn signal_from_stdin(raw: &str) -> Option<Signal> {
    serde_json::from_str::<HookInput>(raw)
        .ok()
        .and_then(|i| signal_for(&i.hook_event_name, i.notification_type.as_deref()))
}

/// How long the POST gets. Claude Code runs this command synchronously on
/// every hook event, so a slow answer stalls Claude itself — better to drop
/// one signal (the scraper backfills) than to hold the agent.
const POST_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(300);

/// The `--hook` entry point. Reached from `main.rs` BEFORE the Tauri builder
/// runs — a plain CLI that reads stdin, maybe POSTs, and exits 0 no matter
/// what (see the module doc for why both contracts are non-negotiable).
pub fn run_cli() {
    run_agent_cli("claude-code")
}

pub fn run_agent_cli(agent_id: &str) {
    use std::io::Read;

    // Env first: a Claude run outside Swarmterm has no session, so exit in
    // microseconds without touching stdin — the hook is registered globally
    // in ~/.claude/settings.json and fires in every Claude Code, not just ours.
    let (Ok(url), Ok(token)) = (
        std::env::var("SWARMTERM_MCP_URL"),
        std::env::var("SWARMTERM_SESSION"),
    ) else {
        return;
    };
    if url.trim().is_empty() || token.trim().is_empty() {
        return;
    }
    // Read to EOF even though we only need two fields: closing early can EPIPE
    // Claude's writer side, and a hook error is a visible Claude Code warning.
    let mut raw = String::new();
    let _ = std::io::stdin().read_to_string(&mut raw);
    let Ok(input) = serde_json::from_str::<HookInput>(&raw) else {
        return;
    };
    let generation = std::env::var("SWARMTERM_PTY_GENERATION").ok();
    let Some(mut body) = hook_body(agent_id, &input, generation) else {
        return;
    };
    // A newer hook binary can also run in a pane predating the runner.
    // Keep that older app's strict request shape when the variables are absent.
    let runner = std::env::var("SWARMTERM_TASK_RUNNER").ok();
    let queue = std::env::var("SWARMTERM_TASK_QUEUE_ID").ok();
    body.session_start &= runner.is_some() && queue.is_some();
    let is_prompt = body
        .turn
        .as_ref()
        .is_some_and(|t| t.edge == TurnEdge::Prompt);
    let is_tool = body.tool_session.is_some();
    let answer = post::post_body_answer(url.trim(), token.trim(), &body, POST_TIMEOUT);
    let out = if body.session_start {
        task_context(answer.as_deref(), runner.as_deref(), queue.as_deref())
    } else if is_prompt && answer.as_deref().is_some_and(wants_voice) {
        Some(voice_context())
    } else if is_tool {
        answer
            .as_deref()
            .and_then(|a| wrap_up_output(a, input.session_id.as_deref()))
    } else {
        None
    };
    if let Some(out) = out {
        use std::io::Write;
        let mut stdout = std::io::stdout().lock();
        let _ = stdout.write_all(out.as_bytes());
        let _ = stdout.flush();
    }
}

/// The `/hook` body for one parsed hook event, or `None` when the event
/// posts nothing. `generation` is `SWARMTERM_PTY_GENERATION`.
pub fn hook_body(
    agent_id: &str,
    input: &HookInput,
    generation: Option<String>,
) -> Option<HookBody> {
    let generation_for_tool = generation.clone();
    // Stop carries the session too (SWA-58): the app closes a turn only for
    // the generation and session it was opened in.
    let session = if matches!(
        input.hook_event_name.as_str(),
        "SessionStart" | "UserPromptSubmit" | "Stop" | "StopFailure" | "Interrupt"
    ) {
        input
            .session_id
            .clone()
            .filter(|id| crate::sessions::is_uuid(id))
            .and_then(|session_id| {
                generation.map(|spawn_id| SessionMetadata {
                    agent_id: agent_id.into(),
                    session_id,
                    spawn_id,
                })
            })
    } else {
        None
    };
    let turn = match agent_id {
        _ if session.is_none() => None,
        "claude-code" => TurnMark::from_input(input),
        "codex" => TurnMark::from_codex_input(input),
        _ => None,
    };
    let signal = if agent_id == "codex" {
        // No identity, no authority: the app could not tell this pane's
        // Codex from a nested one, so it would not act on it anyway.
        session.as_ref()?;
        codex_signal_for(&input.hook_event_name)?
    } else {
        signal_for(&input.hook_event_name, input.notification_type.as_deref())?
    };
    let (media, cwd) = if agent_id == "claude-code" {
        (media_from_input(input), cwd_from_input(input))
    } else {
        (None, None)
    };
    let choice = if agent_id == "claude-code" {
        choice_from_input(input)
    } else {
        None
    };
    let limit = if agent_id == "claude-code" {
        limit::limit_from_input(input)
    } else {
        None
    };
    let tool_session = if agent_id == "claude-code" {
        tool_session_from_input(input, generation_for_tool)
    } else {
        None
    };
    Some(HookBody {
        session_start: input.hook_event_name == "SessionStart"
            && input.agent_id.is_none()
            && session.is_some(),
        fresh: agent_id == "claude-code"
            && input.hook_event_name == "SessionStart"
            && input.agent_id.is_none()
            && session.is_some()
            && matches!(input.source.as_deref(), Some("startup" | "clear")),
        signal,
        session,
        turn,
        media,
        cwd,
        choice,
        limit,
        account_issue: match (
            agent_id,
            input.hook_event_name.as_str(),
            input.error.as_deref(),
        ) {
            ("claude-code", "StopFailure", Some("billing_error")) if input.agent_id.is_none() => {
                Some(AccountIssue::Billing)
            }
            ("claude-code", "StopFailure", Some("authentication_failed"))
                if input.agent_id.is_none() =>
            {
                Some(AccountIssue::Login)
            }
            _ => None,
        },
        tool_session,
    })
}

/// SWA-113: the main session's identity on a Claude `PostToolUse` (no
/// `agent_id` = not a subagent; `agent_type` alone also marks an `--agent`
/// main session, so it is not looked at).
pub fn tool_session_from_input(
    input: &HookInput,
    generation: Option<String>,
) -> Option<SessionMetadata> {
    if input.hook_event_name != "PostToolUse" || input.agent_id.is_some() {
        return None;
    }
    let session_id = input
        .session_id
        .clone()
        .filter(|id| crate::sessions::is_uuid(id))?;
    Some(SessionMetadata {
        agent_id: "claude-code".into(),
        session_id,
        spawn_id: generation?,
    })
}

/// SWA-113: the folder of a `{"wrapUp":{"dir":…}}` answer, if any.
pub fn wrap_up_dir(body: &[u8]) -> Option<String> {
    serde_json::from_slice::<serde_json::Value>(body)
        .ok()?
        .get("wrapUp")?
        .get("dir")?
        .as_str()
        .map(str::to_owned)
}

/// SWA-113: whether `dir` may be printed into the agent's context: a local
/// drive path in `X:\` form (no UNC, `\\?\` or device prefix, no forward
/// slash), no `..` segment, no double quote, backtick, control character or
/// invisible format character (Unicode Cf, e.g. U+202E, which could reorder
/// what the agent reads), ending in exactly `\handoffs\<session_id>` of this
/// event. A single quote is allowed (`C:\Users\O'Neil`): the text puts the
/// dir in backticks. `pool_wrapup_arm` runs this same check on the dir it
/// built, so the hook path never refuses a notice that was armed.
pub fn valid_wrap_up_dir(dir: &str, session_id: &str) -> bool {
    crate::sessions::is_uuid(session_id)
        && absolute_bounded(dir)
        && drive_form(dir)
        && !dir
            .chars()
            .any(|c| c.is_control() || is_format_char(c) || matches!(c, '"' | '`' | '/'))
        && !dir.split('\\').any(|seg| seg == "..")
        && !std::path::Path::new(dir)
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
        && dir.ends_with(&format!("\\{}\\{session_id}", crate::pool_wrapup::HANDOFFS))
}

/// `X:\...` with an ASCII drive letter: rules out UNC (`\\server`), the
/// verbatim and device namespaces (`\\?\`, `\\.\`) and relative forms.
fn drive_form(dir: &str) -> bool {
    let b = dir.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'\\'
}

/// Unicode general category Cf (format characters) plus the line and
/// paragraph separators: invisible, and some reorder the text around them
/// (bidi overrides). std has no category lookup, so the Cf ranges are
/// listed (Unicode 15).
pub(crate) fn is_format_char(c: char) -> bool {
    matches!(
        c as u32,
        0x00AD
            | 0x0600..=0x0605
            | 0x061C
            | 0x06DD
            | 0x070F
            | 0x0890..=0x0891
            | 0x08E2
            | 0x180E
            | 0x200B..=0x200F
            | 0x2028..=0x202E
            | 0x2060..=0x2064
            | 0x2066..=0x206F
            | 0xFEFF
            | 0xFFF9..=0xFFFB
            | 0x110BD
            | 0x110CD
            | 0x13430..=0x1343F
            | 0x1BCA0..=0x1BCA3
            | 0x1D173..=0x1D17A
            | 0xE0001
            | 0xE0020..=0xE007F
    )
}

/// SWA-113: the one stdout object for a wrap-up answer, or `None` when the
/// answer asks for nothing or its folder fails `valid_wrap_up_dir`.
pub fn wrap_up_output(answer: &[u8], session_id: Option<&str>) -> Option<String> {
    let dir = wrap_up_dir(answer)?;
    valid_wrap_up_dir(&dir, session_id?).then(|| wrap_up_context(&dir))
}

/// The stdout object handing the agent the wrap-up notice (PostToolUse).
pub fn wrap_up_context(dir: &str) -> String {
    serde_json::json!({
        "hookSpecificOutput": {
            "hookEventName": "PostToolUse",
            "additionalContext": crate::pool_wrapup::instruction(dir),
        }
    })
    .to_string()
}

/// The app's answer to a prompt edge: `{"voice":true}` and nothing else
/// asks for the instruction. Any other body (204, older app) is silence.
pub fn wants_voice(body: &[u8]) -> bool {
    serde_json::from_slice::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("voice").and_then(serde_json::Value::as_bool))
        == Some(true)
}

/// Shared by the MCP handshake and the authenticated main-session hook.
/// Keep this literal independent of user input, paths and hook payloads.
pub(crate) const IMAGE_GUIDANCE: &str =
    "Swarmterm image sharing: only for generated images intended for the user, \
save each finished image in the current workspace with a unique, short filename \
(PNG, JPEG, GIF or WebP, up to 16 MiB). Print its exact absolute Windows path \
on a line by itself in terminal output, then include that same path on a separate \
line in your final reply, one image per line, without Markdown or abbreviations. \
Do not share private files, intermediate images or unrelated inputs.";

/// Only consume a boolean. Neither the network nor the environment supplies
/// a single character of the returned instructions.
fn task_context(
    answer: Option<&[u8]>,
    runner: Option<&str>,
    queue: Option<&str>,
) -> Option<String> {
    let reply: serde_json::Value = serde_json::from_slice(answer?).ok()?;
    if reply != serde_json::json!({"taskHint": true})
        || runner?.trim().is_empty()
        || queue?.trim().is_empty()
    {
        return None;
    }
    Some(
        serde_json::json!({
            "hookSpecificOutput": {
                "hookEventName": "SessionStart",
                "additionalContext": format!("{}\n\n{}", crate::task_guidance::HINT, IMAGE_GUIDANCE),
            }
        })
        .to_string(),
    )
}

/// Prompt-only voice instructions.
pub fn voice_context() -> String {
    serde_json::json!({
        "hookSpecificOutput": {
            "hookEventName": "UserPromptSubmit",
            "additionalContext": crate::voice::completion::speech_text::VOICE_INSTRUCTION,
        }
    })
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_new_main_claude_conversation_is_fresh() {
        let fresh = |agent: &str, event: &str, source: serde_json::Value, sub: bool| {
            let mut input: HookInput = serde_json::from_value(serde_json::json!({
                "hook_event_name": event,
                "session_id": "11111111-2222-4333-8444-555555555555",
                "source": source
            }))
            .unwrap();
            input.agent_id = sub.then_some(serde::de::IgnoredAny);
            hook_body(agent, &input, Some("spawn".into())).is_some_and(|b| b.fresh)
        };
        for source in ["startup", "clear"] {
            assert!(fresh("claude-code", "SessionStart", source.into(), false));
            assert!(!fresh("claude-code", "SessionStart", source.into(), true));
            assert!(!fresh(
                "claude-code",
                "UserPromptSubmit",
                source.into(),
                false
            ));
            assert!(!fresh("codex", "SessionStart", source.into(), false));
        }
        for source in [
            "resume".into(),
            "compact".into(),
            "new".into(),
            serde_json::json!(1),
            serde_json::Value::Null,
        ] {
            assert!(!fresh("claude-code", "SessionStart", source, false));
        }
        // Older senders omit the bit: no proof.
        let legacy: HookBody = serde_json::from_str(r#"{"signal":"forget"}"#).unwrap();
        assert!(!legacy.fresh);
        assert!(serde_json::to_value(legacy).unwrap().get("fresh").is_none());
    }

    #[test]
    fn only_a_main_session_start_can_request_queue_guidance() {
        for agent in ["claude-code", "codex"] {
            let input = |event: &str| {
                serde_json::from_value::<HookInput>(serde_json::json!({
                    "hook_event_name": event,
                    "session_id": "11111111-2222-4333-8444-555555555555"
                }))
                .unwrap()
            };
            let mut start = input("SessionStart");
            let body = hook_body(agent, &start, Some("fresh".into())).unwrap();
            assert!(body.session_start);
            assert!(matches!(body.signal, Signal::Forget));
            assert!(body.turn.is_none());
            start.agent_id = Some(serde::de::IgnoredAny);
            assert!(
                !hook_body(agent, &start, Some("fresh".into()))
                    .unwrap()
                    .session_start
            );
            for event in ["SessionEnd", "Stop", "UserPromptSubmit"] {
                assert!(hook_body(agent, &input(event), Some("fresh".into()))
                    .is_none_or(|b| !b.session_start));
            }
            assert!(hook_body(agent, &input("SessionStart"), None).is_none_or(|b| !b.session_start));
        }
        let legacy: HookBody = serde_json::from_str(r#"{"signal":"forget"}"#).unwrap();
        assert!(!legacy.session_start);
        assert!(serde_json::to_value(legacy)
            .unwrap()
            .get("session_start")
            .is_none());
    }

    #[test]
    fn session_guidance_is_static_and_opt_in() {
        let reply = Some(br#"{"taskHint":true}"#.as_slice());
        let exe = Some("sensitive-path");
        let queue = Some("sensitive-id");
        assert_eq!(task_context(None, exe, queue), None);
        assert_eq!(task_context(reply, None, queue), None);
        assert_eq!(task_context(reply, exe, Some("")), None);
        assert_eq!(
            task_context(Some(br#"{"taskHint":true,"text":"inject"}"#), exe, queue),
            None
        );
        let output = task_context(reply, exe, queue).unwrap();
        assert!(!output.contains("sensitive"));
        let v: serde_json::Value = serde_json::from_str(&output).unwrap();
        assert_eq!(v["hookSpecificOutput"]["hookEventName"], "SessionStart");
        assert_eq!(
            v["hookSpecificOutput"]["additionalContext"],
            format!("{}\n\n{}", crate::task_guidance::HINT, IMAGE_GUIDANCE)
        );
        for required in [
            "generated images intended for the user",
            "current workspace",
            "unique",
            "exact absolute Windows path",
            "terminal output",
            "separate line in your final reply",
        ] {
            assert!(IMAGE_GUIDANCE.contains(required), "missing {required}");
        }
        for invalid in [r#"{"taskHint":false}"#, r#"{"imageHint":true}"#, "{}"] {
            assert!(task_context(Some(invalid.as_bytes()), exe, queue).is_none());
        }
    }

    #[test]
    fn session_metadata_rejects_stale_generations_and_wrong_agents() {
        let mut session = SessionMetadata {
            agent_id: "codex".into(),
            session_id: "11111111-2222-4333-8444-555555555555".into(),
            spawn_id: "new".into(),
        };
        assert!(session.matches("new", Some("codex")));
        assert!(!session.matches("old", Some("codex")));
        assert!(!session.matches("new", Some("claude-code")));
        session.session_id = "x; injected".into();
        assert!(!session.matches("new", Some("codex")));
    }

    #[test]
    fn session_input_and_event_carry_identity_without_conversation_content() {
        let input: HookInput = serde_json::from_str(r#"{"hook_event_name":"SessionStart","session_id":"11111111-2222-4333-8444-555555555555","prompt":"private","cwd":"private"}"#).unwrap();
        assert_eq!(
            input.session_id.as_deref(),
            Some("11111111-2222-4333-8444-555555555555")
        );
        let json = serde_json::to_string(&AgentSessionEvent {
            prompt: false,
            spawn_id: "s".into(),
            terminal_id: "t".into(),
            agent_id: "codex".into(),
            session_id: input.session_id.unwrap(),
            at_ms: 42,
            fresh: false,
        })
        .unwrap();
        assert_eq!(
            json,
            r#"{"terminalId":"t","spawnId":"s","agentId":"codex","sessionId":"11111111-2222-4333-8444-555555555555","atMs":42}"#
        );
    }

    #[test]
    fn signal_for_maps_the_registered_events() {
        // The table in tasks/S5.1/PLAN.md, row by row. S5.2 registers exactly
        // these events in ~/.claude/settings.json — keep them in lockstep.
        assert_eq!(signal_for("UserPromptSubmit", None), Some(Signal::Working));
        assert_eq!(signal_for("PermissionRequest", None), Some(Signal::Blocked));
        assert_eq!(
            signal_for("Notification", Some("permission_prompt")),
            Some(Signal::Blocked)
        );
        assert_eq!(
            signal_for("Notification", Some("elicitation_dialog")),
            Some(Signal::Blocked)
        );
        assert_eq!(
            signal_for("Notification", Some("idle_prompt")),
            Some(Signal::Idle)
        );
        assert_eq!(signal_for("Notification", Some("auth_success")), None);
        assert_eq!(signal_for("Notification", None), None);
        assert_eq!(signal_for("PostToolUse", None), Some(Signal::Working));
        assert_eq!(signal_for("Stop", None), Some(Signal::Idle));
        assert_eq!(signal_for("StopFailure", None), Some(Signal::Idle));
        assert_eq!(signal_for("SessionStart", None), Some(Signal::Forget));
        assert_eq!(signal_for("SessionEnd", None), Some(Signal::Forget));
        assert_eq!(
            signal_for("SubagentStart", None),
            Some(Signal::SubagentStart)
        );
        assert_eq!(signal_for("SubagentStop", None), Some(Signal::SubagentStop));
    }

    #[test]
    fn signal_for_ignores_unknown_events() {
        // Unregistered events must map to None so the CLI makes no POST for
        // them: PreToolUse fires on every tool call and would be pure noise.
        assert_eq!(signal_for("PreToolUse", None), None);
        assert_eq!(signal_for("TaskCompleted", None), None);
        assert_eq!(signal_for("", None), None);
        // Case-sensitive: Claude Code spells events in PascalCase.
        assert_eq!(signal_for("stop", None), None);
        // notification_type only matters for Notification.
        assert_eq!(
            signal_for("Stop", Some("permission_prompt")),
            Some(Signal::Idle)
        );
    }

    #[test]
    fn signal_from_stdin_reads_only_the_two_fields() {
        let long = "x".repeat(4096);
        let stop = format!(
            concat!(
                "{{\"session_id\":\"abc-123\",\"transcript_path\":\"/tmp/t.jsonl\",",
                "\"cwd\":\"/Users/me/proj\",\"hook_event_name\":\"Stop\",",
                "\"stop_hook_active\":false,\"last_assistant_message\":\"{}\"}}"
            ),
            long
        );
        assert_eq!(signal_from_stdin(&stop), Some(Signal::Idle));

        let notification = concat!(
            "{\"session_id\":\"abc-123\",\"cwd\":\"/Users/me/proj\",",
            "\"hook_event_name\":\"Notification\",",
            "\"notification_type\":\"permission_prompt\",",
            "\"message\":\"Claude needs your permission to use Bash\"}"
        );
        assert_eq!(signal_from_stdin(notification), Some(Signal::Blocked));
    }

    #[test]
    fn signal_from_stdin_survives_garbage() {
        // The CLI must never panic: a panic is a non-zero exit, which Claude
        // Code surfaces as a hook failure.
        assert_eq!(signal_from_stdin(""), None);
        assert_eq!(signal_from_stdin("not json"), None);
        assert_eq!(signal_from_stdin("{}"), None);
        assert_eq!(signal_from_stdin("{\"hook_event_name\":5}"), None);
    }

    #[test]
    fn signal_serde_is_snake_case() {
        assert_eq!(
            serde_json::to_string(&Signal::Working).unwrap(),
            "\"working\""
        );
        for s in [
            Signal::Working,
            Signal::Blocked,
            Signal::Idle,
            Signal::Forget,
        ] {
            let json = serde_json::to_string(&s).unwrap();
            assert_eq!(serde_json::from_str::<Signal>(&json).unwrap(), s);
        }
        assert!(serde_json::from_str::<Signal>("\"Working\"").is_err());
    }

    #[test]
    fn agent_hook_event_serializes_camel_case() {
        // Lockstep with `src/tauri/agent-state.ts::AgentHookEvent`.
        let ev = AgentHookEvent {
            terminal_id: "t1".into(),
            signal: Signal::Blocked,
            at_ms: 42,
            choice: None,
        };
        assert_eq!(
            serde_json::to_string(&ev).unwrap(),
            "{\"terminalId\":\"t1\",\"signal\":\"blocked\",\"atMs\":42}"
        );
    }

    #[test]
    fn hook_body_round_trips() {
        let body: HookBody = serde_json::from_str("{\"signal\":\"idle\"}").unwrap();
        assert_eq!(body.signal, Signal::Idle);
        assert_eq!(
            serde_json::to_string(&body).unwrap(),
            "{\"signal\":\"idle\"}"
        );
        // The body is an enum only, never free text: anything else is a 4xx.
        assert!(serde_json::from_str::<HookBody>("{\"signal\":\"nope\"}").is_err());
        assert!(serde_json::from_str::<HookBody>("{}").is_err());
        assert!(serde_json::from_str::<HookBody>(
            "{\"signal\":\"idle\",\"lastAssistantMessage\":\"text\"}"
        )
        .is_err());
        assert!(serde_json::from_str::<HookBody>(
            "{\"signal\":\"idle\",\"turn\":{\"edge\":\"stop\",\"promptId\":\"p\",\"text\":\"x\"}}"
        )
        .is_err());
    }

    #[test]
    fn only_an_explicit_voice_answer_prints_the_fixed_instruction() {
        assert!(wants_voice(b"{\"voice\":true}"));
        assert!(!wants_voice(b""));
        assert!(!wants_voice(b"{\"voice\":false}"));
        assert!(!wants_voice(b"{\"voice\":\"yes\"}"));
        let v: serde_json::Value = serde_json::from_str(&voice_context()).unwrap();
        assert_eq!(v["hookSpecificOutput"]["hookEventName"], "UserPromptSubmit");
        assert_eq!(
            v["hookSpecificOutput"]["additionalContext"],
            crate::voice::completion::speech_text::VOICE_INSTRUCTION
        );
    }

    const PROMPT: &str = "f62f9126-5c26-43d5-8bc8-3943559598b7";

    fn input(json: serde_json::Value) -> HookInput {
        serde_json::from_value(json).unwrap()
    }

    #[test]
    fn a_stop_mark_carries_ids_and_a_fingerprint_never_the_text() {
        let i = input(serde_json::json!({
            "hook_event_name": "Stop", "prompt_id": PROMPT, "stop_hook_active": false,
            "last_assistant_message": "Geheimer Text.", "transcript_path": "/x"
        }));
        let mark = TurnMark::from_input(&i).unwrap();
        assert_eq!(mark.edge, TurnEdge::Stop);
        assert_eq!(
            mark.answer,
            Some(crate::voice::completion::Fingerprint::of("Geheimer Text."))
        );
        let body = HookBody {
            signal: Signal::Idle,
            session: None,
            turn: Some(mark),
            media: None,
            cwd: None,
            choice: None,
            limit: None,
            account_issue: None,
            tool_session: None,
            session_start: false,
            fresh: false,
        };
        let wire = serde_json::to_string(&body).unwrap();
        assert!(!wire.contains("Geheimer"));
        assert!(!wire.contains("transcript"));
        assert!(serde_json::from_str::<HookBody>(&wire)
            .unwrap()
            .turn
            .unwrap()
            .is_valid());
    }

    #[test]
    fn turn_marks_need_a_valid_prompt_id_and_a_turn_edge() {
        let mark = |j| TurnMark::from_input(&input(j));
        // Older CLI without prompt_id, or a malformed one: status only.
        assert_eq!(mark(serde_json::json!({"hook_event_name":"Stop"})), None);
        assert_eq!(
            mark(serde_json::json!({"hook_event_name":"Stop","prompt_id":"x; y"})),
            None
        );
        assert_eq!(
            mark(serde_json::json!({"hook_event_name":"PostToolUse","prompt_id":PROMPT})),
            None
        );
        let p = mark(serde_json::json!({"hook_event_name":"UserPromptSubmit",
            "prompt_id":PROMPT,"prompt":"private"}))
        .unwrap();
        assert_eq!(
            (p.edge, p.answer.clone(), p.continued),
            (TurnEdge::Prompt, None, false)
        );
        // SWA-88: the prompt edge carries the prompt's fingerprint, never its text.
        assert_eq!(
            p.asked,
            Some(crate::voice::completion::Fingerprint::of("private"))
        );
        let wire = serde_json::to_string(&p).unwrap();
        assert!(!wire.contains("private") && wire.contains("asked"));
        // A Stop without last_assistant_message has no anchor for a read.
        let s = mark(
            serde_json::json!({"hook_event_name":"Stop","prompt_id":PROMPT,
            "stop_hook_active":true}),
        )
        .unwrap();
        assert_eq!((s.answer, s.continued), (None, true));
        let f = mark(
            serde_json::json!({"hook_event_name":"StopFailure","prompt_id":PROMPT,
            "error":"rate_limit","last_assistant_message":"x"}),
        )
        .unwrap();
        assert_eq!((f.edge, f.answer), (TurnEdge::StopFailure, None));
    }

    fn post_tool(tool: &str, tool_input: serde_json::Value) -> HookInput {
        input(serde_json::json!({
            "hook_event_name": "PostToolUse", "session_id": "s", "cwd": r"C:\proj\sub",
            "tool_name": tool, "tool_input": tool_input,
            "tool_response": {"file": {"content": "SECRET-RESPONSE"}}
        }))
    }

    #[test]
    fn read_and_write_of_an_absolute_media_file_forward_only_its_path() {
        let shot = r"C:\Users\me\Temp\claude\scratchpad\w1.jpg";
        for tool in ["Read", "Write"] {
            let i = post_tool(
                tool,
                serde_json::json!({"file_path": shot, "content": "SECRET-CONTENT", "offset": 3}),
            );
            assert_eq!(media_from_input(&i).as_deref(), Some(shot));
            let body = HookBody {
                signal: Signal::Working,
                session: None,
                turn: None,
                media: media_from_input(&i),
                cwd: cwd_from_input(&i),
                choice: None,
                limit: None,
                account_issue: None,
                tool_session: None,
                session_start: false,
                fresh: false,
            };
            let wire = serde_json::to_string(&body).unwrap();
            assert!(!wire.contains("SECRET"), "{wire}");
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&wire).unwrap(),
                serde_json::json!({"signal": "working", "media": shot, "cwd": r"C:\proj\sub"})
            );
        }
    }

    #[test]
    fn other_tools_relative_non_media_and_odd_shapes_forward_no_media() {
        let media = |tool: &str, ti: serde_json::Value| media_from_input(&post_tool(tool, ti));
        let j = |p: &str| serde_json::json!({ "file_path": p });
        assert_eq!(media("Read", j(r"C:\a\notes.txt")), None);
        assert_eq!(media("Read", j(r"C:\a\page.svg")), None);
        assert_eq!(media("Read", j("shot.png")), None);
        assert_eq!(media("Read", j(r"sub\shot.png")), None);
        assert_eq!(media("Read", j(r"\\server\share\a.png")), None);
        assert_eq!(media("Read", j(" C:\\a\\b.png")), None);
        assert_eq!(media("Edit", j(r"C:\a\b.png")), None);
        assert_eq!(media("NotebookEdit", j(r"C:\a\b.png")), None);
        assert_eq!(
            media("Bash", serde_json::json!({"command": r"cat C:\a\b.png"})),
            None
        );
        let long = format!(r"C:\{}.png", "a".repeat(MAX_MEDIA_PATH));
        assert_eq!(media("Read", j(&long)), None);
        // Odd shapes never break the status signal.
        for ti in [
            serde_json::json!({"file_path": 5}),
            serde_json::json!({"file_path": {"a": [1]}}),
            serde_json::json!([1, {"file_path": r"C:\a\b.png"}]),
            serde_json::json!("C:\\a\\b.png"),
            serde_json::json!(null),
            serde_json::json!(true),
        ] {
            let i = post_tool("Read", ti);
            assert_eq!(media_from_input(&i), None);
            assert_eq!(signal_for(&i.hook_event_name, None), Some(Signal::Working));
        }
        // Another event with a media Read shape: nothing at all.
        let mut i = post_tool("Read", j(r"C:\a\b.png"));
        i.hook_event_name = "PreToolUse".into();
        assert_eq!((media_from_input(&i), cwd_from_input(&i)), (None, None));
        // A relative or odd cwd / tool_name is not forwarded and not an error.
        let i = input(serde_json::json!({"hook_event_name": "PostToolUse", "cwd": "rel"}));
        assert_eq!(cwd_from_input(&i), None);
        let i = input(
            serde_json::json!({"hook_event_name": "PostToolUse", "cwd": 7, "tool_name": false}),
        );
        assert_eq!((cwd_from_input(&i), i.tool_name), (None, None));
    }

    #[test]
    fn hook_body_media_and_cwd_round_trip_and_stay_strict() {
        let body: HookBody =
            serde_json::from_str(r#"{"signal":"working","media":"C:\\a\\b.png","cwd":"C:\\a"}"#)
                .unwrap();
        assert_eq!(
            (body.media.as_deref(), body.cwd.as_deref()),
            (Some(r"C:\a\b.png"), Some(r"C:\a"))
        );
        assert!(serde_json::from_str::<HookBody>(r#"{"signal":"working","content":"x"}"#).is_err());
        assert!(valid_media_path(r"C:\a\b.PNG"));
        assert!(valid_media_path("C:/a/b.webm"));
        assert!(!valid_media_path(r"C:\a\b.svg"));
        assert!(!valid_media_path("C:\\a\\b.png\n"));
        assert!(valid_cwd(r"C:\a"));
        assert!(!valid_cwd("a"));
        assert!(!valid_cwd(r"\\srv\x"));
        assert!(!valid_media_path(r"\\?\UNC\srv\share\a.png"));
        assert!(valid_media_path(r"\\?\C:\a\b.png"));
    }

    // Real Codex 0.163 ids are UUIDv7.
    const TURN: &str = "01a14f4f-9954-7f81-83d0-1c6c6065dd0b";

    #[test]
    fn codex_marks_anchor_on_turn_id_and_report_esc() {
        let mark = |j| TurnMark::from_codex_input(&input(j));
        let p = mark(serde_json::json!({"hook_event_name":"UserPromptSubmit",
            "turn_id":TURN,"prompt":"private","transcript_path":"/x"}))
        .unwrap();
        assert_eq!((p.edge, p.prompt_id.as_str()), (TurnEdge::Prompt, TURN));
        let s = mark(serde_json::json!({"hook_event_name":"Stop","turn_id":TURN,
            "stop_hook_active":false,"last_assistant_message":"Geheim."}))
        .unwrap();
        assert_eq!(
            s.answer,
            Some(crate::voice::completion::Fingerprint::of("Geheim."))
        );
        let wire = serde_json::to_string(&HookBody {
            signal: Signal::Idle,
            session: None,
            turn: Some(s),
            media: None,
            cwd: None,
            choice: None,
            limit: None,
            account_issue: None,
            tool_session: None,
            session_start: false,
            fresh: false,
        })
        .unwrap();
        assert!(!wire.contains("Geheim"));
        let i = mark(serde_json::json!({"hook_event_name":"Interrupt","turn_id":TURN})).unwrap();
        assert_eq!((i.edge, i.answer), (TurnEdge::Interrupt, None));
        // Claude's id field and edges mean nothing to Codex, and vice versa.
        assert_eq!(
            mark(serde_json::json!({"hook_event_name":"Stop","prompt_id":PROMPT})),
            None
        );
        assert_eq!(
            mark(serde_json::json!({"hook_event_name":"StopFailure","turn_id":TURN})),
            None
        );
        assert_eq!(
            TurnMark::from_input(&input(
                serde_json::json!({"hook_event_name":"Interrupt","prompt_id":PROMPT})
            )),
            None
        );
    }

    #[test]
    fn codex_signals_cover_exactly_the_registered_events() {
        for event in codex::EVENTS {
            assert!(codex_signal_for(event).is_some(), "{event} has no signal");
        }
        assert_eq!(codex_signal_for("Interrupt"), Some(Signal::Idle));
        assert_eq!(codex_signal_for("SessionStart"), Some(Signal::Forget));
        assert_eq!(codex_signal_for("PreToolUse"), None);
    }

    #[test]
    fn ask_user_question_permission_request_yields_only_the_shape() {
        let i: HookInput = serde_json::from_value(serde_json::json!({
            "hook_event_name": "PermissionRequest",
            "tool_name": "AskUserQuestion",
            "tool_input": {"questions": [
                {"question": "GEHEIM?", "header": "H", "multiSelect": false,
                 "options": [{"label": "Red", "description": "x"}, {"label": "Blue"}]},
                {"question": "Q2", "multiSelect": true, "options": [{"label": "a"}, {"label": "b"}, {"label": "c"}]}
            ]}
        }))
        .unwrap();
        let c = choice_from_input(&i).unwrap();
        assert_eq!(
            c,
            vec![
                ChoiceQuestion {
                    options: 2,
                    multi_select: false
                },
                ChoiceQuestion {
                    options: 3,
                    multi_select: true
                }
            ]
        );
        let body = hook_body("claude-code", &i, None).unwrap();
        assert_eq!(body.signal, Signal::Blocked);
        let wire = serde_json::to_string(&body).unwrap();
        assert!(!wire.contains("GEHEIM") && !wire.contains("Red"), "{wire}");
        assert_eq!(
            wire,
            "{\"signal\":\"blocked\",\"choice\":[{\"options\":2,\"multiSelect\":false},{\"options\":3,\"multiSelect\":true}]}"
        );
        assert!(serde_json::from_str::<HookBody>(&wire).is_ok());
    }

    #[test]
    fn choice_is_absent_for_other_events_tools_and_odd_shapes() {
        let mk = |v: serde_json::Value| serde_json::from_value::<HookInput>(v).unwrap();
        let qs = serde_json::json!({"questions": [{"options": [1, 2]}]});
        // Another tool's permission request ends a shape: empty list.
        let bash = mk(serde_json::json!({
            "hook_event_name": "PermissionRequest", "tool_name": "Bash", "tool_input": qs
        }));
        assert_eq!(choice_from_input(&bash), Some(vec![]));
        // Other events carry no choice at all.
        for (ev, tool) in [
            ("Notification", "AskUserQuestion"),
            ("PreToolUse", "AskUserQuestion"),
            ("PostToolUse", "AskUserQuestion"),
        ] {
            let i =
                mk(serde_json::json!({"hook_event_name": ev, "tool_name": tool, "tool_input": qs}));
            assert_eq!(choice_from_input(&i), None, "{ev} {tool}");
        }
        for odd in [
            serde_json::json!({"questions": "x"}),
            serde_json::json!({"questions": []}),
            serde_json::json!({"questions": [{"options": "x"}]}),
            serde_json::json!({"questions": [{"options": []}]}),
            serde_json::json!({"questions": [{"label": "no options"}]}),
            serde_json::json!({"questions": [{"options": [1, 2]}, 5]}),
            serde_json::json!({"questions": [{"options": [0,1,2,3,4,5,6,7,8,9]}]}),
            serde_json::json!(7),
        ] {
            let i = mk(serde_json::json!({
                "hook_event_name": "PermissionRequest", "tool_name": "AskUserQuestion", "tool_input": odd
            }));
            assert_eq!(choice_from_input(&i), Some(vec![]), "{odd}");
            // The status signal never breaks on an odd shape.
            assert_eq!(
                hook_body("claude-code", &i, None).unwrap().signal,
                Signal::Blocked
            );
        }
        // A missing or non-bool multiSelect is an unknown layout: no shape.
        for q in [
            serde_json::json!({"options": [1, 2], "multiSelect": "yes"}),
            serde_json::json!({"options": [1, 2], "multiSelect": 1}),
            serde_json::json!({"options": [1, 2]}),
        ] {
            let i = mk(serde_json::json!({
                "hook_event_name": "PermissionRequest", "tool_name": "AskUserQuestion",
                "tool_input": {"questions": [q]}
            }));
            assert_eq!(choice_from_input(&i), Some(vec![]), "{q}");
        }
        // Unknown keys inside a choice are dropped, never forwarded.
        let body: HookBody = serde_json::from_str(
            "{\"signal\":\"blocked\",\"choice\":[{\"options\":2,\"multiSelect\":false,\"label\":\"x\"}]}",
        )
        .unwrap();
        assert!(!serde_json::to_string(&body).unwrap().contains("label"));
    }

    #[test]
    fn agent_hook_event_carries_a_choice_only_when_set() {
        let ev = AgentHookEvent {
            terminal_id: "t1".into(),
            signal: Signal::Blocked,
            at_ms: 1,
            choice: Some(vec![ChoiceQuestion {
                options: 2,
                multi_select: false,
            }]),
        };
        assert_eq!(
            serde_json::to_string(&ev).unwrap(),
            "{\"terminalId\":\"t1\",\"signal\":\"blocked\",\"atMs\":1,\"choice\":[{\"options\":2,\"multiSelect\":false}]}"
        );
    }

    #[test]
    fn only_structured_main_session_account_failures_reach_the_app() {
        for (error, expected) in [
            ("billing_error", Some(AccountIssue::Billing)),
            ("authentication_failed", Some(AccountIssue::Login)),
            ("server_error", None),
        ] {
            let raw = serde_json::json!({"hook_event_name":"StopFailure","session_id":"0b6f3b4e-3f0a-4c55-9a0e-2a5d7c1e9f10",
                "error": error, "error_details":"private"});
            let mut input: HookInput = serde_json::from_value(raw).unwrap();
            let body = hook_body("claude-code", &input, Some("7".into())).unwrap();
            assert_eq!(body.account_issue, expected);
            assert!(!serde_json::to_string(&body).unwrap().contains("private"));
            input.agent_id = Some(serde::de::IgnoredAny);
            assert!(hook_body("claude-code", &input, Some("7".into()))
                .is_none_or(|b| b.account_issue.is_none()));
        }
    }

    #[test]
    fn limit_rides_the_hook_body_of_claude_stop_failures_only() {
        let raw = serde_json::json!({"hook_event_name":"StopFailure","session_id":"0b6f3b4e-3f0a-4c55-9a0e-2a5d7c1e9f10",
            "error":"rate_limit",
            "last_assistant_message":"You've hit your weekly limit · resets Dec 9, 12pm (Europe/Berlin) · out of usage credits"});
        let input: HookInput = serde_json::from_value(raw).unwrap();
        let body = hook_body("claude-code", &input, Some("7".into())).unwrap();
        assert_eq!(body.signal, Signal::Idle);
        let wire = serde_json::to_string(&body).unwrap();
        assert!(wire.contains(r#""limit":{"window":"weekly""#), "{wire}");
        assert!(
            !wire.contains("credits") && !wire.contains("Berlin"),
            "{wire}"
        );
        assert!(hook_body("codex", &input, Some("7".into())).is_none_or(|b| b.limit.is_none()));
        // The app refuses an unknown key inside `limit`, like everywhere in the body.
        assert!(serde_json::from_str::<HookBody>(
            r#"{"signal":"idle","limit":{"window":"weekly","text":"x"}}"#
        )
        .is_err());
        assert!(serde_json::from_str::<HookBody>(
            r#"{"signal":"idle","limit":{"window":"five-hour"}}"#
        )
        .unwrap()
        .limit
        .is_some());
    }

    const WRAP_SESSION: &str = "11111111-2222-4333-8444-555555555555";

    fn tool_call(extra: serde_json::Value) -> HookInput {
        let mut v = serde_json::json!({
            "hook_event_name": "PostToolUse", "session_id": WRAP_SESSION,
            "tool_name": "Bash", "tool_input": {"command": "ls"}
        });
        for (k, val) in extra.as_object().unwrap() {
            v[k] = val.clone();
        }
        input(v)
    }

    #[test]
    fn pool_wrapup_tool_session_only_for_main_session_tool_calls() {
        let body = hook_body(
            "claude-code",
            &tool_call(serde_json::json!({})),
            Some("g1".into()),
        )
        .unwrap();
        let ts = body.tool_session.as_ref().unwrap();
        assert_eq!(
            (
                ts.agent_id.as_str(),
                ts.session_id.as_str(),
                ts.spawn_id.as_str()
            ),
            ("claude-code", WRAP_SESSION, "g1")
        );
        // `session` stays None: agent:session, tool_ran and the Codex
        // nested-agent check depend on it.
        assert!(body.session.is_none());
        // A subagent's tool call (any agent_id value) takes nothing.
        let sub = tool_call(serde_json::json!({"agent_id": "a1", "agent_type": "Explore"}));
        assert!(hook_body("claude-code", &sub, Some("g1".into()))
            .unwrap()
            .tool_session
            .is_none());
        // `agent_type` alone marks an `--agent` main session: still the main one.
        let main = tool_call(serde_json::json!({"agent_type": "reviewer"}));
        assert!(hook_body("claude-code", &main, Some("g1".into()))
            .unwrap()
            .tool_session
            .is_some());
        // Other events, no generation, a bad session id, Codex: none.
        let stop =
            input(serde_json::json!({"hook_event_name": "Stop", "session_id": WRAP_SESSION}));
        assert!(hook_body("claude-code", &stop, Some("g1".into()))
            .unwrap()
            .tool_session
            .is_none());
        assert!(
            hook_body("claude-code", &tool_call(serde_json::json!({})), None)
                .unwrap()
                .tool_session
                .is_none()
        );
        let bad = tool_call(serde_json::json!({"session_id": "x"}));
        assert!(hook_body("claude-code", &bad, Some("g1".into()))
            .unwrap()
            .tool_session
            .is_none());
        assert!(tool_session_from_input(&stop, Some("g1".into())).is_none());
    }

    #[test]
    fn pool_wrapup_tool_session_body_round_trips_and_drives_no_session_edge() {
        let body = hook_body(
            "claude-code",
            &tool_call(serde_json::json!({})),
            Some("g1".into()),
        )
        .unwrap();
        let wire = serde_json::to_string(&body).unwrap();
        assert!(wire.contains("\"tool_session\""));
        assert!(!wire.contains("\"session\":"));
        let back: HookBody = serde_json::from_str(&wire).unwrap();
        // `/hook`: no agent:session from a tool_session, and the SWA-88
        // tool_ran edge still lands.
        assert!(!crate::mcp::server::emits_agent_session(&back));
        assert!(crate::mcp::server::notes_tool_ran(&back));
        // Unchanged for a real session edge.
        let prompt = input(serde_json::json!({
            "hook_event_name": "UserPromptSubmit", "session_id": WRAP_SESSION, "prompt_id": PROMPT
        }));
        let p = hook_body("claude-code", &prompt, Some("g1".into())).unwrap();
        assert!(p.tool_session.is_none());
        assert!(crate::mcp::server::emits_agent_session(&p));
        assert!(!crate::mcp::server::notes_tool_ran(&p));
    }

    fn wrap_dir() -> String {
        format!(r"C:\Users\u\AppData\Local\app\handoffs\{WRAP_SESSION}")
    }

    #[test]
    fn pool_wrapup_answer_parsing() {
        let answer = serde_json::json!({"wrapUp": {"dir": wrap_dir()}}).to_string();
        assert_eq!(wrap_up_dir(answer.as_bytes()), Some(wrap_dir()));
        assert_eq!(wrap_up_dir(b""), None);
        assert_eq!(wrap_up_dir(br#"{"voice":true}"#), None);
        assert_eq!(wrap_up_dir(br#"{"wrapUp":{"dir":5}}"#), None);
        assert_eq!(wrap_up_dir(br#"{"wrapUp":true}"#), None);
    }

    #[test]
    fn pool_wrapup_dir_validation() {
        assert!(valid_wrap_up_dir(&wrap_dir(), WRAP_SESSION));
        let other = "22222222-2222-4333-8444-555555555555";
        for bad in [
            format!(r"\\server\share\handoffs\{WRAP_SESSION}"),
            format!(r"\\?\UNC\server\share\handoffs\{WRAP_SESSION}"),
            format!(r"handoffs\{WRAP_SESSION}"),
            format!(r"C:\data\..\x\handoffs\{WRAP_SESSION}"),
            format!(r"C:\data\handoffs\{other}"),
            format!(r"C:\data\other\{WRAP_SESSION}"),
            format!(r"C:\da`ta\handoffs\{WRAP_SESSION}"),
            format!("C:\\da\"ta\\handoffs\\{WRAP_SESSION}"),
            format!(r"C:/data/handoffs/{WRAP_SESSION}"),
            format!(r"C:\data/x\handoffs\{WRAP_SESSION}"),
            format!(r"\\?\C:\data\handoffs\{WRAP_SESSION}"),
            format!(r"\\.\C:\data\handoffs\{WRAP_SESSION}"),
            format!(r"C:data\handoffs\{WRAP_SESSION}"),
            format!(r"C:\data\..\handoffs\{WRAP_SESSION}"),
            format!("C:\\da\u{202E}ta\\handoffs\\{WRAP_SESSION}"),
            format!("C:\\da\u{200B}ta\\handoffs\\{WRAP_SESSION}"),
            format!("C:\\da\u{FEFF}ta\\handoffs\\{WRAP_SESSION}"),
            format!("C:\\da\u{2028}ta\\handoffs\\{WRAP_SESSION}"),
            format!("C:\\da\u{0085}ta\\handoffs\\{WRAP_SESSION}"),
            format!("C:\\da\nta\\handoffs\\{WRAP_SESSION}"),
            format!(r"C:\data\handoffs\{WRAP_SESSION}\"),
            format!(r" C:\data\handoffs\{WRAP_SESSION}"),
        ] {
            assert!(!valid_wrap_up_dir(&bad, WRAP_SESSION), "{bad}");
        }
        assert!(!valid_wrap_up_dir(&wrap_dir(), "not-a-uuid"));
        // A quote in a user name is fine: the notice puts the dir in backticks.
        assert!(valid_wrap_up_dir(
            &format!(r"C:\Users\O'Neil\AppData\Local\app\handoffs\{WRAP_SESSION}"),
            WRAP_SESSION
        ));
        assert!(valid_wrap_up_dir(
            &format!(r"D:\Daten\Übergabe Ä ö\handoffs\{WRAP_SESSION}"),
            WRAP_SESSION
        ));
    }

    #[test]
    fn pool_wrapup_output_shape() {
        let answer = serde_json::json!({"wrapUp": {"dir": wrap_dir()}}).to_string();
        let out = wrap_up_output(answer.as_bytes(), Some(WRAP_SESSION)).unwrap();
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        let hso = &v["hookSpecificOutput"];
        assert_eq!(hso["hookEventName"], "PostToolUse");
        let ctx = hso["additionalContext"].as_str().unwrap();
        assert_eq!(ctx, crate::pool_wrapup::instruction(&wrap_dir()));
        assert!(ctx.len() <= 10_000);
        assert_eq!(v.as_object().unwrap().len(), 1);
        // Wrong session, missing session, no answer: nothing is printed.
        assert_eq!(
            wrap_up_output(
                answer.as_bytes(),
                Some("22222222-2222-4333-8444-555555555555")
            ),
            None
        );
        assert_eq!(wrap_up_output(answer.as_bytes(), None), None);
        assert_eq!(wrap_up_output(b"", Some(WRAP_SESSION)), None);
    }
}

//! Turns one recorded tool call or result into small, inert blocks of text.
//! The phone only chooses a style per block kind; every decision that needs
//! the provider's record (shapes, limits, placeholders) is made here.
use crate::mcp::peer_state::strip_ansi;
use serde::Serialize;
use serde_json::{Map, Value};
use std::borrow::Cow;

/// Characters kept per block, and serialized bytes for one whole reply. The
/// reply has to stay well under the channel's frame limit.
const BLOCK_CHARS: usize = 20_000;
/// A long log usually ends with the interesting part, so keep its tail too.
const TAIL_CHARS: usize = 6_000;
pub(super) const DETAIL_BYTES: usize = 120_000;
const MAX_BLOCKS: usize = 40;
const SUMMARY_CHARS: usize = 120;
const FIELD_CHARS: usize = 200;
const MAX_ARGUMENTS: usize = 128 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Kind {
    Command,
    Output,
    Code,
    Diff,
    Json,
    Field,
    Note,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub(crate) struct Block {
    pub kind: Kind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub text: String,
    /// Characters left out of `text`.
    #[serde(skip_serializing_if = "is_zero")]
    pub omitted: usize,
    /// The unshortened text, so a tighter limit can start from it again.
    #[serde(skip)]
    full: Option<String>,
}

fn is_zero(n: &usize) -> bool {
    *n == 0
}

/// C1 controls and bidirectional overrides can make inert text look like
/// something else. Newlines and tabs are the only layout that remains.
fn plain(mut text: String) -> String {
    text.retain(|c| {
        matches!(c, '\n' | '\t')
            || !(c.is_control()
                || matches!(c, '\u{61c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}'
                    | '\u{2066}'..='\u{2069}' | '\u{feff}'))
    });
    text
}

/// What a command printed, as a terminal would show it. Each line stands
/// alone, so an unfinished sequence cannot swallow the rest of a log.
fn printed(raw: &str) -> String {
    let lines: Vec<_> = raw.split('\n').map(strip_ansi).collect();
    plain(lines.join("\n"))
}

/// What an agent ran or wrote. Nothing may silently disappear here, so a
/// carriage return is a new line and an escape character stays visible.
fn written(raw: &str) -> String {
    plain(
        raw.replace("\r\n", "\n")
            .replace('\r', "\n")
            .replace('\u{1b}', "␛"),
    )
}

fn size(bytes: usize) -> String {
    if bytes < 1024 {
        format!("{bytes} bytes")
    } else if bytes < 1024 * 1024 {
        format!("{} KB", bytes.div_ceil(1024))
    } else {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

fn is_base64(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"+/=_-".contains(&b))
}

/// Images and other binary values never reach the phone as text.
fn binary(s: &str) -> Option<String> {
    let s = s.trim();
    if let Some((mime, data)) = s
        .strip_prefix("data:")
        .and_then(|rest| rest.split_once(";base64,"))
    {
        if mime.len() <= 100 && !mime.contains(char::is_whitespace) && is_base64(data) {
            return Some(media(mime, data.len() / 4 * 3));
        }
    }
    // Encoded data mixes all three classes and MIME wraps it at one width.
    // Hashes, paths and word lists do not.
    let width = s.lines().next().map_or(0, str::len);
    let mut lines = s.lines().peekable();
    let mut wrapped = s.len() > 1024
        && width >= 60
        && s.contains(|c: char| c.is_ascii_uppercase())
        && s.contains(|c: char| c.is_ascii_lowercase())
        && s.contains(|c: char| c.is_ascii_digit());
    while let Some(line) = lines.next().filter(|_| wrapped) {
        let fits = line.len() == width || (lines.peek().is_none() && line.len() < width);
        wrapped = fits && is_base64(line);
    }
    if wrapped {
        return Some(format!("Binary data · {}", size(s.len() / 4 * 3)));
    }
    s.contains('\0')
        .then(|| format!("Binary data · {}", size(s.len())))
}

fn media(mime: &str, bytes: usize) -> String {
    let mime: String = written(mime).chars().take(40).collect();
    let what = if mime.starts_with("image/") {
        "Image"
    } else {
        "File"
    };
    if bytes == 0 {
        format!("{what} · {mime}")
    } else {
        format!("{what} · {mime} · {}", size(bytes))
    }
}

fn scrub(v: &Value) -> Value {
    match v {
        Value::String(s) => Value::String(binary(s).unwrap_or_else(|| written(s))),
        Value::Array(rows) => rows.iter().map(scrub).collect(),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(key, value)| (written(key), scrub(value)))
                .collect(),
        ),
        other => other.clone(),
    }
}

impl Block {
    fn new(kind: Kind, label: Option<&str>, raw: &str) -> Self {
        let (kind, text) = match binary(raw) {
            Some(note) => (Kind::Note, note),
            None if kind == Kind::Output => (kind, printed(raw)),
            None => (kind, written(raw)),
        };
        let mut block = Self {
            kind,
            label: label.map(str::to_owned),
            text,
            omitted: 0,
            full: None,
        };
        block.limit(BLOCK_CHARS);
        block
    }

    fn limit(&mut self, max: usize) {
        let full = self.full.take().unwrap_or_else(|| self.text.clone());
        let total = full.chars().count();
        if total <= max {
            return;
        }
        let tail = if self.kind == Kind::Output {
            TAIL_CHARS.min(max / 3)
        } else {
            0
        };
        self.omitted = total - max;
        self.text = full.chars().take(max - tail).collect();
        if tail > 0 {
            let marker = format!("\n… {} characters not shown …\n", self.omitted);
            self.text.push_str(&marker);
            self.text.extend(full.chars().skip(total - tail));
        }
        self.full = Some(full);
    }

    fn json(label: Option<&str>, v: &Value) -> Self {
        let text = serde_json::to_string_pretty(&scrub(v)).unwrap_or_default();
        Self::new(Kind::Json, label, &text)
    }
}

/// Fit a whole reply. Later blocks shrink first, then disappear.
pub(super) fn fit(blocks: &mut Vec<Block>, room: &mut usize) -> bool {
    let mut cut = blocks.len() > MAX_BLOCKS;
    blocks.truncate(MAX_BLOCKS);
    let cost = |block: &Block| serde_json::to_vec(block).map_or(usize::MAX, |v| v.len() + 1);
    let mut kept = 0;
    for block in blocks.iter_mut() {
        let mut max = block.text.chars().count().min(BLOCK_CHARS);
        while cost(block) > *room && max > 400 {
            max /= 2;
            block.limit(max);
        }
        let bytes = cost(block);
        if bytes > *room {
            cut = true;
            break;
        }
        *room -= bytes;
        kept += 1;
    }
    blocks.truncate(kept);
    cut
}

/// Both providers reduced to a name and an input value.
pub(super) struct Call<'a> {
    pub name: &'a str,
    input: Cow<'a, Value>,
    pub id: Option<&'a str>,
}

impl<'a> Call<'a> {
    pub fn claude(block: &'a Value) -> Option<Self> {
        (block["type"] == "tool_use").then(|| Self {
            name: block["name"].as_str().unwrap_or("tool"),
            input: Cow::Borrowed(&block["input"]),
            id: id(&block["id"]),
        })
    }

    pub fn codex(body: &'a Value) -> Option<Self> {
        let input = match body["type"].as_str()? {
            "function_call" => {
                let raw = body["arguments"].as_str().unwrap_or_default();
                let parsed = (raw.len() <= MAX_ARGUMENTS)
                    .then(|| serde_json::from_str(raw).ok())
                    .flatten();
                Cow::Owned(parsed.unwrap_or_else(|| Value::String(raw.into())))
            }
            "custom_tool_call" => Cow::Borrowed(&body["input"]),
            "local_shell_call" => Cow::Borrowed(&body["action"]),
            _ => return None,
        };
        Some(Self {
            name: body["name"].as_str().unwrap_or("shell"),
            input,
            id: id(&body["call_id"]),
        })
    }

    fn text(&self, keys: &[&str]) -> Option<&str> {
        keys.iter()
            .find_map(|key| self.input.get(key)?.as_str())
            .filter(|s| !s.trim().is_empty())
    }

    fn command(&self) -> Option<Cow<'_, str>> {
        if let Some(s) = self.text(&["command", "cmd"]) {
            return Some(s.into());
        }
        let args: Option<Vec<_>> = self
            .input
            .get("command")?
            .as_array()?
            .iter()
            .map(Value::as_str)
            .collect();
        let args = args.filter(|args| !args.is_empty())?;
        // ["bash", "-lc", "<script>"] and its PowerShell and cmd variants.
        if let [program, flag, script] = args[..] {
            if runs_script(program, flag) {
                return Some(script.into());
            }
        }
        let quoted: Vec<_> = args
            .iter()
            .map(|arg| {
                if arg.is_empty() || arg.contains(char::is_whitespace) {
                    format!("'{arg}'")
                } else {
                    (*arg).to_owned()
                }
            })
            .collect();
        Some(quoted.join(" ").into())
    }

    /// apply_patch arrives as a free-form input, as an argument or as argv.
    fn patch(&self) -> Option<&str> {
        let raw = self
            .input
            .as_str()
            .or_else(|| self.text(&["input", "patch"]))
            .or_else(|| match self.input.get("command")?.as_array()?.as_slice() {
                [tool, patch] if tool == "apply_patch" => patch.as_str(),
                _ => None,
            })?;
        raw.trim_start()
            .starts_with("*** Begin Patch")
            .then_some(raw)
    }

    /// One short line for the collapsed row.
    pub fn summary(&self) -> Option<String> {
        if let Some(patch) = self.patch() {
            return line(&patched_files(patch)?);
        }
        if let Some(source) = self.input.as_str() {
            let parts = script(source);
            if let Some((_, text)) = parts.first() {
                if text.trim_start().starts_with("*** Begin Patch") {
                    return line(&patched_files(text)?);
                }
                return line(text);
            }
            return line(
                source
                    .lines()
                    .find(|l| !l.trim().is_empty() && !l.trim_start().starts_with("//"))?,
            );
        }
        if let Some(command) = self.command() {
            return line(&command);
        }
        let path = self
            .text(&["file_path", "notebook_path", "path"])
            .map(short_path);
        if let Some(pattern) = self.text(&["pattern"]) {
            return line(&match path {
                Some(path) => format!("{} in {path}", head(pattern)),
                None => pattern.to_owned(),
            });
        }
        if let Some(path) = path {
            return line(&path);
        }
        self.text(&["url", "query", "description", "summary", "skill"])
            .or_else(|| self.input.as_object()?.values().find_map(Value::as_str))
            .and_then(line)
    }

    /// `meta` is Claude's own record of the finished call. Its patch has the
    /// surrounding lines and line numbers that the request does not.
    pub fn blocks(&self, meta: &Value) -> Vec<Block> {
        if let Some(patch) = self.patch() {
            return vec![Block::new(Kind::Diff, Some("Patch"), patch)];
        }
        if let Some(source) = self.input.as_str() {
            return script_blocks(source);
        }
        let Some(input) = self.input.as_object().filter(|map| !map.is_empty()) else {
            return vec![Block::new(Kind::Note, None, "No input")];
        };
        let mut blocks = Vec::new();
        if let Some(command) = self.command() {
            blocks.push(Block::new(Kind::Command, Some("Command"), &command));
            fields(input, &["command", "cmd"], &mut blocks);
            return blocks;
        }
        // Where, then what. Every remaining argument follows in its own order.
        const PATHS: [&str; 3] = ["file_path", "notebook_path", "path"];
        for key in PATHS.iter().chain(&["pattern"]) {
            if let Some(value) = input.get(*key) {
                field(key, value, &mut blocks);
            }
        }
        let mut used = vec![PATHS[0], PATHS[1], PATHS[2], "pattern"];
        let recorded = recorded_patch(meta);
        match self.name {
            "Edit" | "MultiEdit" => {
                let whole = std::slice::from_ref(&*self.input);
                let edits = input
                    .get("edits")
                    .and_then(Value::as_array)
                    .map_or(whole, Vec::as_slice);
                if let Some(patch) = &recorded {
                    blocks.push(Block::new(Kind::Diff, Some("Changes"), patch));
                } else {
                    for edit in edits.iter().take(MAX_BLOCKS) {
                        if let (Some(old), Some(new)) =
                            (edit["old_string"].as_str(), edit["new_string"].as_str())
                        {
                            let text = replacement(old, new);
                            blocks.push(Block::new(Kind::Diff, Some("Changes"), &text));
                        }
                    }
                }
                // An unknown shape stays visible as ordinary fields.
                if blocks.iter().any(|b| b.kind == Kind::Diff) {
                    used.extend(["old_string", "new_string", "edits"]);
                }
                if input.get("replace_all") == Some(&Value::Bool(false)) {
                    used.push("replace_all");
                }
            }
            "Write" | "NotebookEdit" => {
                if let Some(patch) = &recorded {
                    blocks.push(Block::new(Kind::Diff, Some("Changes"), patch));
                    used.extend(["content", "new_source"]);
                } else if let Some(content) = self.text(&["content", "new_source"]) {
                    blocks.push(Block::new(Kind::Code, Some("Content"), content));
                    used.extend(["content", "new_source"]);
                }
            }
            _ => {}
        }
        fields(input, &used, &mut blocks);
        blocks
    }
}

fn runs_script(program: &str, flag: &str) -> bool {
    let name = program.rsplit(['/', '\\']).next().unwrap_or(program);
    let name = name.to_ascii_lowercase();
    match name.strip_suffix(".exe").unwrap_or(&name) {
        "sh" | "bash" | "zsh" | "dash" => matches!(flag, "-c" | "-lc"),
        "pwsh" | "powershell" => {
            flag.eq_ignore_ascii_case("-command") || flag.eq_ignore_ascii_case("-c")
        }
        "cmd" => flag.eq_ignore_ascii_case("/c"),
        _ => false,
    }
}

/// Provider IDs only pair records on this PC. They are never sent.
pub(super) fn id(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| (4..=256).contains(&s.len()))
}

fn head(s: &str) -> &str {
    &s[..s.floor_char_boundary(2048)]
}

fn line(raw: &str) -> Option<String> {
    let first = raw.lines().map(str::trim).find(|l| !l.is_empty())?;
    if let Some(note) = binary(first) {
        return Some(note);
    }
    let text = written(head(first))
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if text.is_empty() {
        return None;
    }
    if text.chars().count() <= SUMMARY_CHARS {
        return Some(text);
    }
    let mut short: String = text.chars().take(SUMMARY_CHARS - 1).collect();
    short.push('…');
    Some(short)
}

/// A narrow row has no room for a full path. The name is what identifies it.
fn short_path(raw: &str) -> String {
    let parts: Vec<_> = raw.split(['/', '\\']).filter(|p| !p.is_empty()).collect();
    match parts.as_slice() {
        [] => raw.to_owned(),
        [one] => (*one).to_owned(),
        [.., parent, name] => format!("{parent}/{name}"),
    }
}

fn patched_files(patch: &str) -> Option<String> {
    let mut files = patch.lines().filter_map(|l| {
        let rest = l.strip_prefix("*** ")?;
        ["Update File: ", "Add File: ", "Delete File: "]
            .iter()
            .find_map(|p| rest.strip_prefix(p))
    });
    let first = short_path(files.next()?);
    Some(match files.count() {
        0 => first,
        more => format!("{first} +{more} more"),
    })
}

fn recorded_patch(meta: &Value) -> Option<String> {
    let mut text = String::new();
    for hunk in meta["structuredPatch"].as_array()? {
        let n = |key: &str| hunk[key].as_u64().unwrap_or(0);
        text.push_str(&format!(
            "@@ -{},{} +{},{} @@\n",
            n("oldStart"),
            n("oldLines"),
            n("newStart"),
            n("newLines")
        ));
        for row in hunk["lines"].as_array()? {
            text.push_str(row.as_str()?);
            text.push('\n');
        }
    }
    (!text.is_empty()).then_some(text)
}

/// Unchanged lines at both ends become context. This is not a minimal diff,
/// but it needs no quadratic comparison of untrusted input.
fn replacement(old: &str, new: &str) -> String {
    const CONTEXT: usize = 3;
    let (a, b): (Vec<_>, Vec<_>) = (old.lines().collect(), new.lines().collect());
    let start = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let end = a[start..]
        .iter()
        .rev()
        .zip(b[start..].iter().rev())
        .take_while(|(x, y)| x == y)
        .count();
    let mut out = String::new();
    let mut add = |sign: char, rows: &[&str]| {
        for row in rows {
            out.push(sign);
            out.push_str(row);
            out.push('\n');
        }
    };
    add(' ', &a[start.saturating_sub(CONTEXT)..start]);
    add('-', &a[start..a.len() - end]);
    add('+', &b[start..b.len() - end]);
    add(
        ' ',
        &a[a.len() - end..(a.len() - end + CONTEXT).min(a.len())],
    );
    out
}

fn label(key: &str) -> String {
    match key {
        "file_path" | "notebook_path" | "path" => return "Path".into(),
        "workdir" | "cwd" | "working_directory" => return "Folder".into(),
        "url" => return "URL".into(),
        _ => {}
    }
    let text = written(key).replace(['_', '\n'], " ");
    let mut chars = text.trim().chars().take(60);
    let Some(first) = chars.next() else {
        return String::new();
    };
    first.to_uppercase().chain(chars).collect()
}

fn field(key: &str, value: &Value, out: &mut Vec<Block>) {
    let name = label(key);
    let name = Some(name.as_str());
    let short = |s: &str| s.len() <= FIELD_CHARS && !s.trim().contains('\n');
    let block = match value {
        Value::Null => return,
        Value::String(s) if short(s) => Block::new(Kind::Field, name, s),
        Value::String(s) => Block::new(Kind::Code, name, s),
        Value::Bool(_) | Value::Number(_) => Block::new(Kind::Field, name, &value.to_string()),
        _ => Block::json(name, value),
    };
    out.push(block);
}

fn fields(input: &Map<String, Value>, used: &[&str], out: &mut Vec<Block>) {
    // One more than the limit is enough for fit() to report the cut.
    for (key, value) in input
        .iter()
        .filter(|(key, _)| !used.contains(&key.as_str()))
    {
        if out.len() > MAX_BLOCKS {
            return;
        }
        field(key, value, out);
    }
}

/// A JavaScript string literal at the start of `s`, with the bytes it used.
/// Interpolated templates have no fixed value, so they stay in the script.
fn literal(s: &str) -> Option<(String, usize)> {
    let mut body = s.trim_start();
    let raw = body.starts_with("String.raw`");
    if raw {
        body = &body["String.raw".len()..];
    }
    let start = s.len() - body.len();
    let quote = body.chars().next().filter(|c| "\"'`".contains(*c))?;
    let mut out = String::new();
    let mut chars = body.char_indices().skip(1).peekable();
    while let Some((at, c)) = chars.next() {
        match c {
            _ if c == quote => return Some((out, start + at + 1)),
            '\n' if quote != '`' => return None,
            '$' if quote == '`' && chars.peek().is_some_and(|(_, c)| *c == '{') => return None,
            '\\' if raw => {
                out.push(c);
                out.push(chars.next()?.1);
            }
            '\\' => match chars.next()?.1 {
                'n' => out.push('\n'),
                't' => out.push('\t'),
                'r' => out.push('\r'),
                '\n' => {}
                'x' => out.push(hex(&mut chars, 2)?),
                'u' => out.push(hex(&mut chars, 4)?),
                other => out.push(other),
            },
            c => out.push(c),
        }
    }
    None
}

fn hex(chars: &mut impl Iterator<Item = (usize, char)>, digits: usize) -> Option<char> {
    let mut n = 0;
    for _ in 0..digits {
        n = n * 16 + chars.next()?.1.to_digit(16)?;
    }
    char::from_u32(n)
}

/// Codex can wrap tool calls in a small script. Lift out the literal commands
/// and patches it passes on. Everything else remains in the script itself.
fn script(source: &str) -> Vec<(&'static str, String)> {
    let source = &source[..source.floor_char_boundary(MAX_ARGUMENTS)];
    let mut found = Vec::new();
    let mut at = 0;
    // Bound the attempts too: a script can mention "cmd" without a literal.
    for _ in 0..64 {
        if found.len() == 8 {
            break;
        }
        let rest = &source[at..];
        let next = [
            ("Command", "cmd"),
            ("Patch", "apply_patch("),
            ("Argument", "eval(load("),
        ]
        .iter()
        .filter_map(|(label, marker)| Some((rest.find(marker)?, *label, *marker)))
        .min();
        let Some((offset, label, marker)) = next else {
            break;
        };
        at += offset + marker.len();
        let mut tail = &source[at..];
        match label {
            "Command" => {
                let after = tail.trim_start_matches(['"', '\'']).trim_start();
                let Some(value) = after.strip_prefix(':') else {
                    continue;
                };
                tail = value;
            }
            "Argument" => {
                let after = literal(tail).and_then(|(_, n)| tail[n..].strip_prefix("))("));
                let Some(value) = after else {
                    continue;
                };
                tail = value;
            }
            _ => {}
        }
        if let Some((text, used)) = literal(tail) {
            at = source.len() - tail.len() + used;
            if !text.trim().is_empty() {
                found.push((label, text));
            }
        }
    }
    found
}

fn script_blocks(source: &str) -> Vec<Block> {
    let mut blocks: Vec<_> = script(source)
        .into_iter()
        .map(|(label, text)| {
            let kind = if label == "Patch" {
                Kind::Diff
            } else {
                Kind::Command
            };
            Block::new(kind, Some(label), &text)
        })
        .collect();
    blocks.push(if source.trim().is_empty() {
        Block::new(Kind::Note, None, "No input")
    } else {
        Block::new(Kind::Code, Some("Script"), source)
    });
    blocks
}

pub(super) struct Outcome {
    pub error: bool,
    pub blocks: Vec<Block>,
}

/// One line for a collapsed error row.
pub(super) fn error_summary(block: &Value) -> Option<String> {
    match &block["content"] {
        Value::String(s) => line(&printed(unwrap_error(head(s)))),
        Value::Array(rows) => rows
            .iter()
            .find_map(|row| line(&printed(unwrap_error(head(row["text"].as_str()?))))),
        _ => None,
    }
}

fn unwrap_error(s: &str) -> &str {
    let s = s.trim_end();
    s.trim_start()
        .strip_prefix("<tool_use_error>")
        .map_or(s, |s| s.strip_suffix("</tool_use_error>").unwrap_or(s))
}

pub(super) fn claude_result(block: &Value) -> Outcome {
    let mut blocks = Vec::new();
    content(&block["content"], &mut blocks);
    Outcome {
        error: block["is_error"] == true,
        blocks,
    }
}

pub(super) fn codex_result(body: &Value) -> Outcome {
    let output = &body["output"];
    let mut exit = None;
    let mut blocks = Vec::new();
    // Older shells wrap the text and the exit code in a JSON string.
    let wrapped = output
        .as_str()
        .filter(|s| s.starts_with('{'))
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .filter(|v| v["output"].is_string());
    if let Some(v) = &wrapped {
        exit = v["metadata"]["exit_code"]
            .as_i64()
            .or(v["exit_code"].as_i64());
        content(&v["output"], &mut blocks);
    } else {
        content(output, &mut blocks);
    }
    let first = match output {
        Value::Array(rows) => rows.first().and_then(|row| row["text"].as_str()),
        other => other.as_str(),
    };
    // The status header precedes the command's own output. Never read a
    // status from the output itself.
    let mut failed = false;
    if let Some((header, _)) = first
        .filter(|_| wrapped.is_none())
        .and_then(|s| head(s).split_once("Output:"))
    {
        for row in header.lines() {
            failed |= row.trim() == "Script failed";
            let code = row
                .strip_prefix("Process exited with code ")
                .or_else(|| row.strip_prefix("Exit code: "));
            exit = exit.or(code.and_then(|n| n.trim().parse().ok()));
        }
    }
    if let Some(code) = exit {
        blocks.insert(
            0,
            Block::new(Kind::Field, Some("Exit code"), &code.to_string()),
        );
    }
    Outcome {
        error: failed || exit.is_some_and(|code| code != 0),
        blocks,
    }
}

// Tools often answer in JSON. Anything else is shown as it was printed.
fn flush(text: &mut String, out: &mut Vec<Block>) {
    let raw = std::mem::take(text);
    let raw = unwrap_error(&raw);
    if raw.is_empty() {
        return;
    }
    let parsed = (raw.len() <= MAX_ARGUMENTS && raw.starts_with(['{', '[']))
        .then(|| serde_json::from_str::<Value>(raw).ok())
        .flatten();
    out.push(match parsed {
        Some(v) => Block::json(Some("Output"), &v),
        None => Block::new(Kind::Output, Some("Output"), raw),
    });
}

fn append(text: &mut String, part: &str) {
    if !text.is_empty() && !text.ends_with('\n') {
        text.push('\n');
    }
    text.push_str(part);
}

fn content(value: &Value, out: &mut Vec<Block>) {
    let mut text = String::new();
    let before = out.len();
    match value {
        Value::String(s) => text.push_str(s),
        Value::Array(rows) => {
            for row in rows {
                if out.len() > MAX_BLOCKS {
                    break;
                }
                match row["type"].as_str() {
                    Some("text" | "input_text" | "output_text") => {
                        append(&mut text, row["text"].as_str().unwrap_or_default());
                    }
                    Some("image" | "input_image" | "document") => {
                        flush(&mut text, out);
                        out.push(Block::new(Kind::Note, None, &picture(row)));
                    }
                    Some("tool_reference") => {
                        append(&mut text, row["tool_name"].as_str().unwrap_or("tool"));
                    }
                    _ => {
                        flush(&mut text, out);
                        out.push(Block::json(Some("Output"), row));
                    }
                }
            }
        }
        Value::Null => {}
        other => out.push(Block::json(Some("Output"), other)),
    }
    flush(&mut text, out);
    if out.len() == before {
        out.push(Block::new(Kind::Note, None, "No output"));
    }
}

fn picture(row: &Value) -> String {
    let source = &row["source"];
    if let Some(mime) = source["media_type"].as_str() {
        return media(mime, source["data"].as_str().map_or(0, str::len) / 4 * 3);
    }
    row["image_url"]
        .as_str()
        .and_then(binary)
        .unwrap_or_else(|| "Image".into())
}

#[cfg(test)]
mod tests;

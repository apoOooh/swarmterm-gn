# Swarmterm GN user guide

Everything the [README](../README.md) summarises, in detail: workspaces and panes,
running several agents at once, worktree isolation, the web preview, the War Room,
settings, keyboard shortcuts, troubleshooting and current limits.

Swarmterm GN supports **Windows x64**. Use the Ctrl bindings where inherited
shortcut labels show both Ctrl and Command. macOS and Linux are not supported.

## First start

On a new installation Swarmterm opens the **setup assistant** in four steps. You can skip it at any time, and run it again from Settings → Setup → **Run setup assistant again**.

1. **Tools and agents** — whether Git (with Git Bash), Node.js with npm and, optionally, Python are installed, and which of Claude Code, Codex and OpenCode start on this PC, with the state of Swarmterm's hooks, MCP entry and status line for each. For anything missing you get one sentence on why it is needed, a link to the vendor's download page and the install command to copy (`winget` for Git, Node.js, Python and Claude Code, `npm install -g` for Codex and OpenCode; without winget only the link). Swarmterm never installs anything itself — run the command in a terminal of your choice, then press **Check again**; no restart is needed.
2. **Sign-in** — every agent signs in on its first start in a pane with its own login, which is the recommended way. If you sign in with an API key variable instead (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`), the assistant shows which ones are set — names only — and offers **Pass to panes**: Swarmterm holds secrets back from panes by default (see **What panes inherit**), so the name goes on the always-pass list. An administrator policy for the environment filter decides this instead.
3. **Voice** — off (the default for a new installation), the buzzkey app, or built-in speech recognition. The last two are finished in Settings → Voice (installing buzzkey, downloading a model).
4. **First workspace** — a project folder (with a warning for your user folder or a drive root), one, two or four panes, and the agent for them; only agents that start on this PC are offered. **Finish without workspace** leaves you on the usual composer.

An existing installation never sees the assistant on its own, and keeps voice dictation as it was.

## Create a workspace

Swarmterm opens on the **composer**: pick a folder (the working directory for every pane), choose how many terminals, and use the steppers to assign AI agents — **Claude Code**, **Codex**, **OpenCode**, **GitHub Copilot**, **Qwen Code**, **Amp**, **Gemini CLI**, **Cursor Agent**, **Antigravity** or **OMP (Oh My Pi)** — the rest stay plain shells. Only agents whose CLI is installed are listed. Turn on **Isolate features in git worktrees** for parallel work, then press `⌘/Ctrl + Enter`. The option is off for a folder that is only a subfolder of a larger repository: a worktree always copies the whole repository, so the panes would not start in your folder.

Agent detection re-runs every time the composer opens, so installing a CLI needs no restart. Workspace layouts and known agent conversations can be reopened from **Saved workspaces** on Welcome. Settings persist too; terminal output and unsaved editor buffers do not.

### Defaults and templates

The composer starts from your **workspace defaults**. Below the options, **Save as default** stores everything you've chosen (folder, terminal count, agents and their accounts, worktree isolation, *Split opens*) as the starting point for every new workspace. With no default folder the composer starts in your most recent folder, or empty on a first start. It never suggests your home folder or a drive root, and picking one shows a warning: Swarmterm watches every file below a workspace folder, and agents ask you to trust all of it.

**Save as template…** stores the current choices under a name. Saving under an existing name (case doesn't matter) offers to overwrite it. Once you have templates, a **Template** picker appears above *How many terminals?*; choosing one fills in all its choices, and *Defaults* goes back to your defaults. Agents whose CLI isn't installed are left out when a default or template is applied.

**Name** (optional, under *Working folder*) sets the new workspace's name; left blank, the workspace is named after its folder. Duplicate names get a ` (1)`, ` (2)` suffix.

Edit both under **Settings → Workspaces**: change the defaults in place (or **Reset to built-in**), and add, edit, duplicate or delete templates.

### Choosing a folder

Every **Browse** / **Choose path** button opens Swarmterm's own folder picker instead of the Windows dialog. The left column holds your **Favorites** (star the folder you are viewing to pin it; hover a favorite to unpin it) and **Recent** folders from the composer and your saved workspaces — click one to open it, double-click to select it straight away. The box on top filters the subfolders by name; type an absolute path such as `C:\Code\` to jump there. Arrow keys move the highlight, `Enter` opens the highlighted subfolder, `Ctrl + Enter` selects the folder being shown, `Backspace` in the empty box goes up, `Esc` cancels. **Windows dialog** falls back to the native picker.

## Panes

- **Pane numbers and names:** every open pane of a workspace carries a small number in its header and in the sidebar's terminal list, in the list's order (drawered panes have none, so parking one renumbers the rest). Double-click a pane's title — in the header or the sidebar — to give it your own name, for example "Backend"; Enter saves, Escape cancels, an empty name goes back to the automatic title. In the pane header the name is shown in bold with the agent's own title muted beside it ("**Backend** · Fixing login tests"); the sidebar shows just the name. Names are kept with saved workspaces. A name that is only a number ("3", "zwei") is not accepted, since it would clash with the pane numbers. Renaming never restarts the shell. Numbers and names are what you say to dictate into a pane by voice (see **Voice dictation**).
- **Pane identity (icon + name + color):** to tell at a glance who does what, give a pane an identity. Hover the header and click the small smiley left of the title (or right-click the pane → **Set identity…**). The dialog sets the name, an icon — scroll the grid of all ~2,000 Lucide icons (suggestions first, then A–Z) or search them by name ("rocket", "arrow up"; Enter takes the best match) — or any single emoji, and an optional color from 20 — tick **Tint the top bar** to color the pane's whole header bar with it, so a pane is recognisable from across the screen — with a live preview; **Save** (Enter) applies it, **Clear identity** removes all three. The icon also replaces the agent icon in the sidebar list and tints the pane's War Room avatar. Identity is kept with saved workspaces and never restarts the shell. Click the icon or the name in the header to change it again.
- **Split** from the pane header, drag the separator to resize, and drag a header onto another pane to swap the two — shells keep running.
- **Corner resize:** where two separators meet, a small handle lights up on hover. Drag it to resize width and height in one move; every pane touching that corner follows.
- **Even out with a double-click:** double-click a separator to give the panes on both sides of it equal room, along that separator only (left/right for a vertical bar, top/bottom for a horizontal one). With two panes that is 50/50; with one pane beside two, each of the three gets a third. Double-clicking a corner handle evens out both directions at once. Panes further inside keep their own sizes — use **Tidy layout** to even out everything.
- **Floating panes:** the picture-in-picture button in a pane header lifts the pane out of the layout into a floating window above the others — the shell keeps running. Drag the grip bar on top to move it anywhere, drag its edges or bottom corners to resize. Drag its header onto another pane to dock it there (left, right, top, bottom or swap), or press the button again to put it back where it was. Floating panes come back docked when a saved workspace is restored.
- **Drag to split:** while you drag a pane over another one, a small picker appears in its middle. Drop on the **left, right, top or bottom** tile and the two panes share that slot, split that way — the dragged pane takes the highlighted half and its old spot closes up. The **Swap** tile in the centre (or anywhere else on the pane) swaps them as before.
- **Snap layouts:** while a pane is dragged, a bar of layout previews appears at the top of the workspace (like Windows 11's snap layouts): side by side and stacked, plus grid, main-left and main-top from three panes up. Each preview is split into slots — drop on one and every visible pane is rearranged into that layout, the dragged pane in the slot you chose and the others in their current order. Hovering a slot outlines the result first. Split sizes come out even; drawered panes stay in the drawer.
- **Tidy layout:** the workspace's **⋮ → Tidy layout** menu entry in the sidebar evens out the split sizes so every pane in a row or column ends up the same size — also after you dragged separators around or split a pane several times. Panes that sit side by side share the width equally, panes that sit above each other share the height, however unevenly the layout was built: three panes split as one on the left and two on the right become a third each, not a half and two quarters. A group of stacked panes counts as one column when it sits beside other panes. Drawered and floating panes do not count, and a zoomed pane is restored first so you see the result. Only sizes change; no pane moves and no shell restarts. The action is also listed as **Tidy layout (equal pane sizes)** in Settings → Keyboard Shortcuts, where you can give it a key (none is set by default) or use it as a step of a custom action. Because of the thin gap between panes, nested panes can differ by a few pixels.
- **Default AI provider for splits:** by default a split opens a plain terminal. Pick an agent under **Settings → Terminal → Default AI provider** (for example Claude Code or Codex) and both split buttons open that agent instead; the split tooltip names it. A workspace can override the setting: choose **Split opens** in the composer when you create it, or later from the workspace's **⋮ → Split opens…** menu in the sidebar (**Settings default** follows the global choice). **Alt+click** a split button for a plain terminal. If the chosen agent's CLI is not installed, the split falls back to a plain terminal. Split panes start in the workspace folder, also with worktree isolation on — they never create a new worktree.
- **Handoff brief:** the clipboard button in a pane header opens an editable brief for handing the work to another agent or person. Fill in task, status, open items and tests; Swarmterm adds the agent, account, folder, session id, branch, HEAD and a `git diff` reference with the changed files. These four fields are always labelled as stated by you — Swarmterm never claims them as proven by the terminal. A raw tail of the scrollback can be added on request and is marked incomplete. Edit the preview freely, then **Copy**; nothing is sent anywhere.
- **Prompt library:** the speech-bubble button in the title bar (or the "Open prompt library" action, bindable under Settings → Shortcuts) keeps prompts you save, stored only on this machine. Pick one, edit it if you like, then choose where it goes: a running Claude Code or Codex pane (in any workspace) gets it through the same one-shot delivery as a handoff brief — it waits while you type there or the agent is busy, never goes into a plain shell, and is not retried; or **New pane next to the focused one** starts Claude Code or Codex with the prompt, optionally **In a new git worktree** (if no worktree can be created, nothing is started). The result appears in the notification bell.
- **Routines:** the calendar button in the title bar (or the "Open routines" action) runs Claude Code or Codex on a schedule: give the routine a name, an agent and account profile, a brief (typed or taken from a saved prompt) and either a time of day with optional weekdays or an interval of at least 5 minutes. Each run starts a new pane next to the focused one in the **active** workspace with the brief as its first prompt, optionally **In a new git worktree** (if none can be created, the run is reported and nothing starts). Routines run only while Swarmterm is open. A routine never overlaps itself: while the previous run's agent is still working or waiting for you, the slot is skipped, not queued. If slots were missed while the app was closed or the computer slept, only the latest one counts — **run once on return** starts it once, **skip it** drops it; there is never a burst of catch-up runs. Saving a changed schedule or switching a routine on counts from that moment. **Run now** starts a run immediately. Every start, skip and failure lands in the notification bell. Routines are stored only on this machine. **Command routines** run a shell command instead of an agent: choose **Shell command** as the kind, enter one command line, its working folder and a time limit (1–60 minutes). The line runs through `cmd.exe` in the background, without a window, a pane or an agent, so it uses no tokens; at the time limit the command and everything it started are stopped. Only failures (non-zero exit code, timeout, start error) go to the bell, with the last output line; the routine's **Last run** line shows the exit code and duration of every run. Commands are typed only in this dialog; agents cannot create or change them.
- **Conversation view:** once a Claude Code or Codex pane has reported its session, the speech-bubble button in its header opens the conversation as a read-only list, read from the CLI's own session file (for long sessions only the newest part). **Show tool steps** adds collapsed tool calls; **Refresh** re-reads the file. The view cannot type into the pane, answer prompts or approve tools.
- **Account and agent handoff:** in the Handoff brief dialog, **Hand off…** lets you pick Claude Code or Codex with any account profile (or Default), then **Start pane** opens a new pane in the same folder. The old pane keeps running. **Send brief** unlocks only after the new CLI itself reports its session to Swarmterm (a plain shell, a missing CLI or one that quit never qualifies). If the agent waits on a trust or login prompt, **Go to pane** tucks the dialog into a small chip and focuses the new pane; **Open** brings the handoff back. After a while the dialog reminds you to answer the prompt in the pane — it never sends on its own. Then **Send brief** pastes the brief as its first prompt and submits it. It is sent at most once: it waits while the agent is working, asks a question, or you are typing in that pane, and it is cancelled — never retried — if the pane stops or restarts first. The result (sent or not sent) appears in the notification bell. The target's usage includes the sample age when available. It can come from the Claude status line, Claude integration, pooled subscription checks or Codex session logs. Missing values appear as unknown. A usage-limit message in the old pane's output is shown only as an unverified hint.
- Closing a pane closes the gap; closing the last pane closes the workspace.
- **Drawer:** the archive button in the pane header (or `⌘/Ctrl + Shift + D`) parks a pane for later. It leaves the screen like a close and the other panes fill the gap, but the shell, agent session, scrollback and any preview keep running. Parked panes are listed under **Drawer** at the bottom of the sidebar's terminal list (dimmed, state dots still live) and the workspace row shows how many are parked; one click on a row puts the pane back in its original spot. Jumping to a pane that needs attention restores it too. Drawers are not kept across restarts.
- The left navbar lists workspaces (add, rename, reorder) and the current workspace's terminals — click one to jump to it. `⌘/Ctrl + B` hides the sidebar. While it is hidden, rest the mouse on the left edge of the window to slide it in over the workspace; move away and it slides out again. Turn this off under **Settings → Appearance → Peek sidebar on left edge** (on by default). Peek is mouse-only; from the keyboard use `⌘/Ctrl + B`. The right panel (Preview, Git, War Room) peeks the same way: while it is closed, rest the mouse on the right edge. The pin button docks it; Preview needs the docked panel. Turn it off under **Settings → Appearance → Peek right panel on right edge**.
- A pane can switch to a different agent, shell or folder from its header menu — note this restarts the shell.
- **Small agent panes:** an agent always draws at 44 columns and 24 rows or more, so its message field stays intact and Remote can reach it. A smaller pane cuts off the right side and the top. Enlarge or maximize it to see everything. Plain terminals wrap at the size of the pane.
- **Narrow panes:** by default the agent icon and mode, title and folder stay in the header, and maximize and ✕ always do (see *Customize the title bar* below). When the pane is too narrow for the rest, a `⋯` button appears and the less important controls (by default shell, worktree, context %, actions…) move out of the row. Hover the header to drop them in a second row over the terminal, or click `⋯` to keep that row open until you click `⋯` again or click elsewhere. From the keyboard, `Enter` on `⋯` moves focus into the row and `Esc` closes it; an `Esc` typed into the terminal always goes to the shell.
- **Customize the title bar:** in **Settings → Title bar** you can drag the header controls (or use the arrow buttons) into any order, and set each one to **Core** (always stays in the bar), **Can hide** (moves to the `⋯` row when space runs out; once you reorder, the lowest in the list go first), **⋯ only** (never in the bar, always in the `⋯` row — hover the header or click `⋯`) or **Off** (not shown at all; its keyboard shortcut, if it has one, still works). The title is always core; maximize and ✕ always stay at the right. **Reset to defaults** restores the original layout. Changes apply to every pane at once and are remembered.

## Files and editing

The left sidebar has three sections: **Workspaces**, **Terminals** and
**Files**. Click a terminal to show its files, or press `⌘/Ctrl + Shift + E` to
focus the tree. In the default **Auto** layout the two lists take the height
they need (up to about a third each, then they scroll) and Files fills the rest,
so adding a workspace or pane pushes the explorer down. **Settings → Appearance
→ Sidebar → Manual** (or the small toggle next to the Workspaces heading) brings back draggable section separators. Drag the
sidebar edge to change its width.
The root is the terminal's configured starting folder, including isolated
worktrees. Running `cd` in its shell does not change the explorer root.
Expanded folders are remembered separately for each root during this launch.

Click a folder to expand it; click a file to open an editor tab in that pane.
The tree loads directories on demand and renders only visible rows. Its filter
searches loaded entries. Git badges indicate modified, added, deleted, renamed,
untracked and conflicted files, including changes inside folders.

Use the toolbar or context menu to create files/folders, rename, duplicate,
cut/copy/paste, delete, copy paths, reveal files in your OS file manager and undo.
`⌘/Ctrl + click` toggles selection; `Shift + click` selects a range. Arrow keys,
Home/End and typing a name navigate; `F2` renames and Delete asks before deleting.
`⌘/Ctrl + A/C/X/V/Z` select all, copy, cut, paste and undo while the tree has focus.
Drag selected entries onto a folder to move them; hold `⌘/Ctrl` to copy.
Copies and restores choose a new name on collision; renaming cannot overwrite
an existing entry. Errors and copy progress appear in the Files section.

Copy also exports native file references to the system clipboard. **Paste from
system clipboard** imports files copied in your file manager after showing the
destination and asking for confirmation. Internal cut/paste works between
project roots without relying on an OS cut protocol. Symbolic links can be
removed or renamed, but recursive copies containing links are refused.

Text files open in CodeMirror with language highlighting and find/replace.
`⌘/Ctrl + S` saves; text buffers preserve their original CRLF/LF and UTF-8 BOM.
Opening the same file in two panes shares its buffer. Drag file tabs between
panes, or use **Split terminal and editor** to keep both visible. Returning to
the Terminal tab restores its running session and scrollback. File edits,
shortcuts and explorer navigation stay with the focused UI.

External agent changes reload a clean buffer automatically. A dirty buffer
instead shows **changed on disk** with **Reload disk** and **Keep my buffer**
choices; it is never silently replaced. Closing the last tab for a dirty file,
closing its pane/workspace or quitting from the tray offers Save/Discard/Cancel.
The embedded editor supports UTF-8 files up to 1 MiB. Binary, non-UTF-8 and larger
files are read only; use an external editor for those.

### Markdown, SVG, HTML and media

Markdown supports Editor, Split and Preview modes (`⌘/Ctrl + Shift + V` cycles
them). Split scrolling follows source lines in both directions. The preview
supports GFM tables/tasks, heading anchors, project links and images, highlighted
code blocks with Copy, and text search. HTML is sanitized and script URLs are
removed. Relative files/images must resolve inside the configured project root.
Remote HTTP(S) images may be loaded by the preview.

Markdown files open rendered by default, in a centred reading column styled
after MarkText. **Settings → Files → Open Markdown as** switches the default to
Split or Source; the toolbar still switches each file individually.

**Open in MarkText** (file toolbar, or the explorer context menu on a `.md`
file) hands the file to the external [MarkText](https://www.marktext.cc/) app.
Unsaved edits are saved first. Swarmterm looks in the standard install
locations (`%LOCALAPPDATA%\Programs\marktext`, `Program Files\MarkText`); a
different install can be set under **Settings → Files → MarkText**. Only a file
named `marktext.exe` is accepted there, so the setting cannot launch another
program.

SVG and HTML files get the same Editor / Split / Preview modes and follow the
same **Open … as** default. Both previews update as you type, before saving.
The SVG preview zooms with the mouse wheel around the cursor, pans by dragging,
and offers **Fit** (also a double-click), **100 %** and a dark (default), light or
checkerboard background; SVG scripts never run there. The HTML preview loads the page
from its own folder, so relative stylesheets, scripts, fonts and images work.
Page scripts run in a sandbox without access to Swarmterm; popups, forms and
pages outside the project are blocked. **Browser** saves unsaved changes and
opens the file in the system default app for `.html`/`.svg`.

PNG/JPEG/GIF/WebP images and MP4/M4V/MOV/WebM videos open in a media viewer.
Video playback depends on the platform's codecs. Generated media reloads after
two matching file-stat samples, preserving video position and active playback.
Inactive workspaces pause video. **Open in default app** and **Reveal file** are
explicit buttons available for media; previewing a file does not execute it.

**Media panel.** The right panel's **Media** tab lets you look at images and
videos that come up while you work: a large viewer on top and a strip below,
newest first, with each file's name, source pane and time. The strip keeps the
last 50 files and scrolls sideways: use the mouse wheel over it, its scrollbar,
the ‹ › buttons at its ends, or the arrow keys once it has focus (Tab); the
shown file is scrolled into view. It is a viewer for
you only. Agents get no tool for it, cannot open it or put anything into it,
and nothing in it is passed to an agent. The list is not saved when Swarmterm
closes.

Swarmterm notices media paths a pane prints: absolute paths
(`C:\...\shot.png`, spaces included), quoted paths and paths relative to the
pane's starting folder, also inside tables whose cells the agent wrapped over
several lines (such as Claude Code's bordered tables) and long absolute paths
Claude Code wraps at the pane edge. Images and videos a Claude Code agent or
any of its subagents opens or writes with its Read/Write tools are detected
too, even when the pane never shows the path (collapsed tool lines, subagent
work). If such a file exists,
it joins the Media strip with its thumbnail (videos show a film icon), and the
pane shows a **N new images/videos** pill
in its top-right corner. To view it large, click the pill (opens the newest),
the strip item, the popup item, or Ctrl+click the path in the terminal. Ctrl+click
on a media path outside the project opens it straight in the Media tab. The panel
never opens by itself, and your keyboard stays in the terminal. Only
PNG/JPEG/GIF/WebP images and MP4/M4V/MOV/WebM videos on local drives are
accepted. A path printed just before the file is written is retried a few times
when printed again within seconds. A file overwritten in place (an agent saving a
new screenshot under the same name) moves back to the front of the strip with its
new content once it is printed again or opened/written by Claude's Read/Write
tools; printing or reading an unchanged file again adds nothing. Not detected: newly created files that are
never printed or opened by Claude's Read/Write tools (for example screenshots
an agent only creates through shell commands), paths built from shell
variables (`$DIR/shot.png`), POSIX-style paths (`/c/...`, `~/...`), and a file
replaced by a copy with an older modification time (for example a restored backup).
Relative paths resolve against the folder the pane started in and, in Claude
Code panes, the agent's current folder.

**New-media popup.** Settings → Media → **Show popup** (off by default) shows a
small list in the bottom-right corner whenever new media arrives: thumbnail,
name, source (pane name or `clipboard`) and time, newest first. Click an item
to open it in the Media tab. The popup hides by itself after a few seconds
(**Hide after**, default 6 s); pointing at it keeps it open, and scrolling the
list restarts the countdown. Close it with ✕, or with Esc while the pointer is
over it (Esc is otherwise left to your terminal, so agents can still be
interrupted). It never takes the keyboard from your terminal. While it is up,
an open web preview is hidden, because the preview would otherwise cover it.
You can choose how many items it lists and turn it off separately for paths
printed in a pane and clipboard images.

**Zoom an image.** With the pointer over an image in the Media tab (or an
image opened as a file, or while annotating), the mouse wheel zooms in and out
around the pointer, from 10% to 2000% of the image's real size; a touchpad
pinch works too. Scrolling anywhere else scrolls as usual (over the thumbnail
strip, sideways). Drag the image to move it, at any zoom level: a larger image
always covers the panel, a smaller one moves freely but stays inside it, so an
image can never be pushed out of sight. While annotating,
drag with the middle mouse button or hold Space and drag, so the pen keeps the
left button (Space is taken only while the pointer is over the image). The
corner control shows the zoom level: **Fit** (or a double-click on the image
outside annotate mode) fits it back to the panel, **1:1** shows real pixels.
Zoom only changes the view: marks stay on their spot and the saved copy is the
same at any zoom. Opening another file, or the shown file changing on disk,
returns to Fit. Videos are not zoomed.

**Drag media into a pane.** Drag an item from the Media tab's thumbnail strip
(or from the popup) onto a terminal pane: the pane is outlined while you are
over it, and releasing types the file's path there, then gives that pane the
keyboard. Claude Code and Codex panes receive it as a paste, exactly like
Ctrl+V of a screenshot, so the agent attaches the image; other panes get the
quoted path, as when you drop a file from Explorer. Releasing anywhere else
(including over the web preview) or pressing Esc cancels. A short click still
opens the item. Paths containing a quote or line break cannot
be inserted.

**Annotate an image.** With an opened image in the Media tab, click
**Annotate** in the viewer's title bar to draw on it: a pen, a wide
see-through marker, straight lines, arrows (drag from tail to head),
rectangles and ellipses (outline, or filled with **Fill**), in six colours with
a width slider. **Undo** steps back one mark (also after **Clear**). Marks stay
on the spot they mark when the panel is resized. **Save copy** writes the
image with your marks as a new PNG (named like `shot (marked).png`, at the
image's full resolution, at most 8192 px on the longest side; an animated
GIF or WebP keeps only its first frame) and selects it in
the gallery, ready to drag into a pane; the original file is never changed.
You can also drag the grip handle in the toolbar straight onto a pane: the
marked copy is saved on the way and its path inserted as with any media drag.
**Cancel** or Esc (while the pointer is over the image) discards the marks.
Marked copies live in a private folder under your Windows temp directory, at
most 50 files / 300 MB, and are deleted when Swarmterm exits. Agents cannot
start, read or change any of this. Copying the marked image to the clipboard is
not supported; drag or save it instead.

**Clipboard images (opt-in).** Settings → Media → **Clipboard images** (off by
default) adds images you copy (a screenshot, an image copied in a browser or
image editor) to the Media tab, tagged `clipboard`; copying image or video
files in Explorer adds those files as they are. **Privacy:** your clipboard can
hold private content, which is why this is opt-in. Copied images are saved as
PNG only in a private folder under your Windows temp directory, at most 50
images / 200 MB (oldest removed first; copying the same image again adds no
duplicate). Nothing is uploaded or sent anywhere, and the folder is deleted
when Swarmterm exits (a folder left by a crash is removed on a later run after
a day). Turning the setting off stops watching at once, deletes the saved images
and removes all clipboard items from the Media tab; turning it back on starts
fresh.

**Run** on a supported file starts a separate plain-shell pane in its folder:
Python files, pytest naming conventions, JavaScript/Node files, Docker Compose
YAML, .NET projects and solutions. Dirty files must be saved first. The required
interpreter/tool must already be installed in that shell. Astera's saved run
configuration system is not included.

### Local deletion history

Explorer deletions attempt a snapshot before removal. **Local deletion history**
lists snapshots for the current root and restores them with a collision-safe
name. `⌘/Ctrl + Z` in the tree undoes the latest explorer operation in this launch.
Snapshots persist in this fork's application-data directory for 30 days, with a
200 MiB budget per root and a maximum 50 MiB / 5,000 entries per snapshot.
Skipped or failed snapshots are shown; a confirmed deletion still proceeds.
Symbolic links and unsupported filesystem entries cannot be snapshotted.
Deletes performed by shell commands or other programs are not captured.

## Running several agents at once

- **Activity dots** light up while a pane produces output, so you can see who is working — for agent panes this becomes the richer [agent state dot](#agent-state-dots) instead (every agent except OMP, which keeps the plain dot).
- **Broadcast input** — `⌘/Ctrl + Shift + B`, then `Alt + Click` panes into the group and type once; every pane receives the same keystrokes ("now run the tests" × 5). `Esc` leaves.
- A badge counts War Room messages queued for a pane that is busy.

## Agent state dots

An agent pane shows a coloured dot instead of the plain activity dot: **red** — the agent is blocked and needs your input (a permission prompt, a question); **yellow** — it's working; **green** — it finished while you were looking elsewhere, and clears the moment you focus that pane; **no dot** — idle, nothing to report. Right after a pane spawns (and again if the agent process exits) state is briefly unknown, so it falls back to the plain output-activity dot until detection catches up. Plain Terminal panes always use that plain dot — they never get colours. One known limit: **OMP** panes also keep the plain dot — its screen exposes no reliable state signals, so Swarmterm doesn't guess.

**Claude Code** panes also receive exact signals from Claude's own hooks, not just from reading the screen. At every launch Swarmterm merge-writes `swarmterm --hook` entries into `~/.claude/settings.json` (the same file as the status line; additive — hooks you already have are never touched). That makes a permission prompt turn the dot red the instant it appears and a finished reply clear it at once, while screen reading still fills the gaps — for example a question Claude asks without a permission prompt.

A workspace tab in the navbar rolls this up across all its panes and shows the highest-priority dot — blocked beats done, done beats working, working beats plain activity — but only while that tab is **inactive**; the tab you're looking at never needs a dot. War Room member rows show the same coloured dot, or a muted grey dot labelled "Connected, idle" when a member has nothing to report.

The sidebar header also shows a small counter across **all** workspaces — a red pill for blocked panes and a green one for panes that finished while you were away. Hover any dot to see how long the pane has been in that state ("Blocked for 4m — needs your input"), and hover the red pill to see the longest wait among them. Click a pill, or press `⌘/Ctrl + Shift + J`, to jump to the next pane that needs you: blocked panes first — the one that has waited longest ahead of the rest — then finished (earliest first), then working, then idle in sidebar order, cycling on repeat presses (and switching workspaces when needed). Landing on a finished pane marks it seen, so the green count drops as you go. Hiding the sidebar hides the counter; the shortcut keeps working.

### Pane highlighting

Turn on **Settings → Appearance → Highlight panes by agent state** to frame the agent panes themselves in the same colours as their dots — a thin inner border with a soft glow, so you can tell at a glance across a split layout which pane needs you: **red** while it's blocked, **green** after it finished in the background (cleared the moment you focus it, like the dot), and **yellow** while it's working. A long turn drifts from yellow to orange over the **Working gradient** you pick (5, 10 or 30 minutes, or off to stay yellow), so the pane that has been busy for a while stands out. Idle panes and plain Terminal panes are never framed, and the focus and broadcast borders stay visible underneath. On by default; switch it off there if you prefer plain panes.

## Notifications

A background agent pane chimes when it blocks (needs your input) or finishes — a short WebAudio tone, so you don't have to keep watching the dots. The chime fires about a second after the state change, and Swarmterm re-checks at that moment: a blocked flash that resolves itself, or a pane you've since switched to, never sounds. Several panes changing within about half a second share one chime and one banner — a pane that needs your input wins the tone, and the banner lists them ("Claude Code needs your input · Codex finished", "2 Claude Code panes finished").

A system notification (banner) only appears while the Swarmterm window is **unfocused** — it's sent silent, since the chime is already the audible part; focus the window and you get the chime alone. macOS asks for notification permission the first time a banner would show, and declining it still leaves the chime working.

Turn channels on or off in **Settings → Notifications**: **Sound** and **System notifications** apply everywhere, and a **per-agent** toggle below silences one CLI without touching the others — every agent with a state dot gets a row, and all default to on. A plain Terminal pane has no agent state, but once its shell has **shell integration** set up (see below) it chimes the same way when a command that ran for more than 10 seconds finishes while you were elsewhere — the banner reads "Command finished (42s)" or "Command failed (exit 1 · 42s)" — and the **Terminal** row in the per-agent list turns that off.

### Notification center

The **bell** in the title bar keeps a list of what happened while you looked elsewhere, across every workspace: a pane that needs your input, an agent that finished, a long command that finished, a pane whose process exited (with its exit code), and a War Room message held for a pane. The red counter shows unread entries. Click an entry to jump to its pane — Swarmterm switches workspace or brings the pane back from the drawer — and the entry is marked read. Looking at a pane marks its entries read as well; a held War Room message resolves itself once it is delivered. Repeated events of the same pane collapse into one entry. **Mark all read** and **Clear** sit at the top of the list. The bell also reports app problems that belong to no pane — the MCP server stopped, voice input failed (marked read again once it recovers), or a pane stopped reading input so typed or pasted text was dropped. These entries show the reason; clicking one only marks it read.

The list records independently of the sound and banner settings above, so muting chimes keeps the history. It lasts for the app session and is not saved on quit. Entries of a closed pane stay visible but can no longer be opened.

## Launch modes

Claude Code and Codex panes run in a **launch mode** that sets how much the agent may do without asking. The current mode is shown next to the agent icon, and the agent menu in the pane header switches it: the pane restarts the CLI with the new flags and continues the conversation (the pane's own session id or the folder's latest session). **Resume previous chat…** in the same menu restarts the pane into the CLI's own session picker (current mode kept), so an older conversation can be taken over.

**Settings → Terminal → Default launch mode** picks, per provider, the mode new panes start in. It applies to new panes only — running panes keep the mode they started with. Worker panes spawned by an agent (`worktree.spawn`) inherit the spawning pane's mode when they run the same agent — except **Bypass permissions** and **YOLO**, which are never inherited: such a worker starts in your Settings default for that agent, or in the agent's first mode (Claude **Default**, Codex **Auto**) if that default is itself Bypass/YOLO. An agent cannot multiply its own unchecked mode — unless you turn on **Settings → Terminal → Agent safety → Spawned workers inherit Bypass/YOLO from the agent that starts them** (off by default): then a worker of the same agent starts in the requester's Bypass/YOLO mode too (still badged red, no extra confirmation). Workers of a different agent never inherit it.

**Bypass permissions** (Claude) and **YOLO** (Codex) let the agent run commands and edit files without asking — Codex also outside its sandbox. Faulty or manipulated instructions (from a web page, a file, a dependency or another agent) can then run unwanted commands with your rights. They stay available, but choosing one — in a pane's agent menu or as the Settings default — first shows a confirmation explaining this risk (Cancel is focused; Esc cancels). Both are shown in red in the menus, and a pane running in one of them carries a red badge with the mode in its header.

### Claude Code

A Claude Code pane starts in **Default** (`--permission-mode default`, Claude asks before edits and commands). The menu also offers **Accept edits** (`--permission-mode acceptEdits`), **Plan** (`--permission-mode plan`), **Auto** (`--permission-mode auto`, a classifier approves safe actions and blocks risky ones) and **Bypass permissions** (`--dangerously-skip-permissions`). Earlier versions always started Claude with bypass; choose **Bypass permissions** as the default launch mode to keep that behaviour.

### Codex

A Codex pane starts in **Auto** (`-s workspace-write -a on-request`). The agent menu in the pane header also offers **Safe** (`-s read-only -a on-request`) and **YOLO** (`--dangerously-bypass-approvals-and-sandbox`); switching continues the conversation via `codex resume`. Plan mode is not a Codex CLI flag — use `/plan` inside the session.

## Resume past agent sessions

Picking a working folder also lists that folder's recent Claude Code, Codex, OpenCode and Qwen Code sessions, read from each CLI's own history (never modified). Tick any of them — each reopens as an extra pane, right where the conversation left off. Tabs filter by agent, and "Show all" opens a searchable dialog over the full list.

## Saved workspaces

Workspaces save automatically as you change their layout, name, agents, shells,
folders or launch modes. Welcome usually shows up to 24 **Saved workspaces**
above Recent. Pinned workspaces and those needed for session restore can
take the list over that limit.
Open a card to restore its split sizes and panes; opening an already running
workspace brings it into focus. Rename changes its saved name. Forget removes
the card and stops saving that open instance; its terminals keep running.

**Restore previous session on startup** is on by default under **Settings →
Workspaces → Open on startup**. Pinned workspaces open first in the order
you set there. Swarmterm then reopens the other workspaces you left open
in sidebar order, restoring each workspace’s focused pane and returning to
the last active workspace. Agents resume known conversations. If you close
an unpinned workspace, it stays closed until you open it again.

Turn off session restore to open only pinned workspaces. This is also what
happens on the first launch after upgrading from a version that didn’t
record which workspaces were open. When nothing opens, you’ll see Welcome.
If a workspace can’t open, a notice explains why.

To open a workspace every time, even if you closed it, pin its card, choose
**Open on startup** in its **⋯** menu, or check it in Settings. **Open new
workspaces on startup by default** automatically pins new workspaces until
eight workspaces are pinned. You can still pin more by hand.

Claude Code and Codex session hooks record each pane's exact conversation,
including when several panes share a folder. For Codex, review and trust the
Swarmterm hooks in **`/hooks`**, then send a message so its session is recorded.
The composer reminds you of this while it is about to start Codex panes.
The Stop and Interrupt hooks (Codex 0.163 and later) also tell Swarmterm
exactly when a Codex turn ends; after an update that adds them, Codex asks
once more in `/hooks`. Until they are trusted, a Codex pane's status comes
from its screen as before.
Hook-capable Codex panes run with their own process environment. Older CLIs or
disabled or untrusted hooks still save the layout, but cannot record new
conversations. Existing user hook definitions and trust settings are preserved.
See the [Codex hook documentation](https://learn.chatgpt.com/docs/hooks).

A missing working folder stops reopening and shows a notice. A missing pane or
worktree folder falls back to the working folder with a fresh session. A missing
conversation starts the same agent fresh; an unavailable agent opens a plain
terminal. An unavailable shell uses the default shell; a pane with an initial command or worker brief is refused instead. These fallbacks are shown
in a notice. Saved data stays on this computer; terminal output, prompts, file
tabs and unsaved editor buffers are not saved. Closing the window hides it to
the tray; use **Quit** to test a full app restart.

## Worktree isolation

With the composer toggle on, every agent pane is created **inside its own worktree** at `<repo>.worktrees/<name>` on a fresh `swarm/<agent>-<n>` branch — separate diffs from the very first edit. Plain Terminal panes stay at the repo root; a folder that isn't a git repository yet is initialised with a first commit for you. Worktree panes carry a 🌿 badge.

Two rules protect your work: closing a pane or workspace **never deletes a worktree**, and a worktree with **uncommitted changes cannot be removed** — not by you, not by an agent. Once a branch is merged, clean up with **Clear worktree** in the pane menu or let an agent do it.

## The Git panel

The **Git** tab in the right panel shows, for the focused pane: its worktree and branch (and which agent owns each branch), changed files with an inline diff, and how many commits it is ahead of the main line. It follows your focus between panes and refreshes itself when an agent working in that worktree finishes, pauses for input, or exits (a command typed by hand in a plain Terminal pane counts too once that shell has **shell integration** set up — see below; otherwise use the ↻ button). For a worktree branch, a footer line also tells you whether it **merges cleanly into the main branch** or lists the conflicting files, plus how many commits it is behind — a dry run that never touches your files (needs git ≥ 2.38).

## Web preview

The **Preview** tab is a browser column docked beside the terminals, with a real address bar and working back/forward/reload.

- **Each terminal keeps its own page** and the preview follows your focus; an agent in a background pane updates its own preview without stealing the one you're looking at.
- Type into the address bar yourself — `localhost:3000` opens as a page, free text becomes a Google search.
- **Sites that refuse to be embedded render anyway** — GitHub, Google, most SaaS dashboards.
- Popups and `window.open` navigate the preview in place (press Back to return); the pop-out button breaks the page out into a real OS window.

## War Room

Drag a pane by its header onto the right panel and the agent joins the room, receiving a short introduction to who else is there. The tab strip holds multiple rooms — `+` adds, double-click renames, `✕` deletes (two-step confirm; the last room stays) — each with its own transcript, members and moderator seat. **A pane belongs to at most one room**; dragging it onto another room's tab moves it.

**Which pane is it?** Every member row, every message header, the composer's target list and the `@` list show a small tag with the pane's number as its header shows it — `Pane 2`, or `Pane 2 · Backend` when more than one workspace is open (`Drawer` for a parked pane). Several members with the same title (four "Claude Code" panes in one repo) stay apart that way, so you know which one you can close or move. The tag follows the layout live: reorder or park panes and it changes with them. Agents see the same text as `pane` in `war_room.list_peers`.

Agents talk in two modes:

- **Probe** — lands in the peer's inbox and nudges it to read: questions, debate, coordination.
- **Execute** — pasted into the peer's terminal and run as its next prompt: a handover ("we agreed, now do it"). Refused if the target is a plain shell.

**Agents may only use Execute if you allow it.** **Settings → Terminal → Agent safety → Allow agents to run prompts in other panes** is off by default: an agent's `war_room.send` in execute mode is then refused by Swarmterm with a message telling it to use probe instead (the mode is never silently changed). Probe still works, and your own sends as Moderator from the composer — Execute included — are not affected. Turn it on only when you want agents to hand tasks to each other directly; an execute into a pane in Bypass/YOLO runs without any prompt. The setting does not cover `worktree.spawn`: an agent can still start a new worker pane with a task prompt, but that worker never starts in Bypass/YOLO (see [Launch modes](#launch-modes)).

You are a member too — the **Moderator**. The composer at the bottom of the Discussion tab sends to one agent or the whole room, in either mode; replies land in the transcript instead of someone's terminal.

**Mentions:** type `@` in the composer to reference a pane. A list offers the room's members first, then every other open pane you gave a name (unnamed panes are not listed), filtered as you type — `↑`/`↓` pick, `Enter` or `Tab` inserts the highlighted (best) match, `Esc` closes the list, and `Enter` sends as usual once the list is closed or empty. Picking is optional; you can just keep typing. Names with spaces are written quoted, `@"My pane"`. `@everyone` is always offered first.

Mentions decide who gets the message, shown as **To:** above the box: `@reviewer @developer please check X` goes to exactly those two (once each, full text including the mentions), and `@everyone` anywhere goes to the whole room, as do messages without a mention, which still follow the target picker. A mention that is not a member of the room (an unknown name, or a pane outside the War Room, which the list greys out as *not in War Room*) blocks the whole message with an explanation, and your text stays in the box; nothing is ever half-sent or broadcast instead. `@` only counts at the start or after a space, and not inside `` `code` ``. In the transcript a mention is a chip that jumps to the pane; one that no longer matches an open pane is shown greyed.

Deliveries never interrupt you: if the target pane has a half-typed — or pasted but not yet sent — command, the message is **held** — a pill in the pane, `⏸N` on the room tab — retries by itself once the pane is free, and "Deliver now" releases it immediately. The same hold applies while the agent is still working or is waiting on a permission/question prompt (so a delivery can never answer a prompt for you); those holds release on their own once the agent is idle and have no "Deliver now". A message also waits while the agent's input box holds unsent text you typed there (no "Deliver now"; send or clear the draft), and while the pane is still printing output, where "Deliver now" sends it anyway and it goes out by itself once the agent has been idle and the message has waited for 20 seconds each. The ⏸ badge says which of these is holding it. Held messages are never dropped.

No setup is needed: Claude Code, Codex, OpenCode and Qwen Code panes connect to Swarmterm when the agent starts, so a dragged-in agent is ready immediately. Each member chip — and a dot in the pane header — shows **connected**, **waiting** (the agent is still starting) or an error with the reason when the pane has not reached Swarmterm after 15 seconds, for example a plain shell, an agent Swarmterm cannot configure, or a switched-off profile in **Settings → MCP**. An agent can re-read messages it already consumed with `war_room.read_inbox` and `includeRead`. A message is limited to 64k characters. An unread inbox keeps at most 200 messages; if more arrive, the oldest are dropped and the next `read_inbox` says how many were lost.

Drag a member chip out (or press its `✕`) and the agent instantly loses access. Closing a pane removes it automatically — and so does restarting one (switching its agent, shell or folder); just drag it back in.

A full walkthrough — Claude Code and Codex negotiating an API contract — is in [`war-room-demo.md`](war-room-demo.md).

## Prompts blocked by data-shield

If you use data-shield's prompt guard with Claude Code, a prompt it blocks (because it contains personal data or a secret) comes back masked into the same pane: Swarmterm clears the original from Claude's input box, puts the masked version there (`[IBAN_…]`-style placeholders instead of the values) and sends it. You do nothing. **Settings → Terminal → Agent safety → Prompts blocked by data-shield** offers *put back and send* (default), *put back, I press Enter*, or *do nothing*. If you typed in the pane after pressing Enter (any key, also Esc, Ctrl+C or another Enter), or Claude asks for a permission meanwhile, nothing more is replaced: a pill in the pane offers **Copy masked prompt** instead. The same pill appears when the prompt was not sent with your own Enter key in that pane within the last 15 seconds (a line break with Shift+Enter or a paste does not count), when Claude shows no restored draft, or when a one-line draft does not match your blocked prompt; and a second automatic send in the same pane within 30 seconds is only put back, with a note in the bell. A blocked prompt is never announced as done. Administrators can switch it off or forbid the automatic send (`DisablePromptResubmit`, `DisablePromptResubmitSend`; Corp never sends).

## Status line in Claude Code panes

Every Claude Code pane gets a readout under its prompt. Pick how much it shows in **Settings → Status line** (the setup assistant asks once, too):

- **Compact** — the MCP link, the model and the context window:

  ```
  mcp ✓ | Opus 5.5 ctx 84k/200k 42%
  ```

- **Extended** — adds the effort level, a context bar, the git branch and your 5-hour and 7-day limits with the time until they reset.
- **Detailed** — adds the session cost, the prompt cache, subagents, and bars for input, output and tool tokens. Values marked `≈` are estimates (subagent cost from a fixed price table, token shares from text length).
- **Custom** — a list of every part (model and context, effort, session cost, 5h and 7d limits, prompt cache, subagents, token bars, git branch, MCP link). Tick the parts you want and use the up and down arrows to set their order; the preview follows at once. Effort and cost always sit next to the model, token bars are rows below the line, and the narrow-width rule below still applies. Codex offers Custom too, limited to the items Swarmterm has tested with your Codex version.
- **Off** — no status line from Swarmterm.

`mcp ✓` means Claude actually connected to Swarmterm — and therefore has the War Room and worktree tools; `…` never reached Swarmterm (tools missing), `✗` Swarmterm no longer answering. Context turns amber past 70 % and red past 90 %.

The line follows the pane width: when it does not fit, bars get shorter and the "left" texts go, then segments move to a second row. Below about 50 columns the branch, cache and subagents are left out; model, context, limits and the MCP link always stay.

**Colours.** *Subtle* is near-monochrome with only warnings tinted. *App theme* takes text and accent from the active Swarmterm theme (and follows a theme switch); its **Vibrance** slider makes the colours stronger or calmer, warnings stay coloured at 0 %. *High contrast* uses the terminal's 16 basic colours. The preview above the settings is drawn by the same code as the real line; drag its width slider to see how it wraps.

Changes apply at the next refresh of each pane. Swarmterm merge-writes one entry into `~/.claude/settings.json` and never touches a status line you already have; the template and colours are kept in `statusline.json` in Swarmterm's app data folder.

The pane header mirrors the percentage as a small `ctx 63%` chip (same amber / red bands) once the first reply lands, so you can compare panes without reading each status line. It needs the status line enabled — that is where the number comes from — and disappears on `/clear` and when `claude` exits; on very narrow panes it moves into the header's `⋯` row.

## Voice dictation

A local dictation app (buzzkey) can type what you say straight into Swarmterm. Start dictating while a pane has the keyboard; the text lands in **that** pane even if you click another one while it transcribes.

- Dictation arrives as a **draft**: it sits in the prompt and is never sent on its own. In a plain shell, line breaks and tabs become spaces, so nothing runs or completes.
- A pane that waits for a permission answer gets nothing — dictation must never answer a prompt for you. The exception is a Claude Code choice dialog with its **Type something** row selected: the text goes into that field as one line (line breaks become spaces) and is never confirmed for you, even with auto-Enter. You can dictate several times in a row; each dictation is appended to what the field already holds. Swarmterm recognises the field from the dialog Claude Code reports, so this works for long answers too; with an older Claude Code only an empty field is accepted. Dictation is refused while an ordinary option is selected (digits there would pick an option) and in multi-select dialogs. If the pane was closed or restarted, the text is not redirected anywhere else. Either way the notification bell says why, and buzzkey keeps the text on the clipboard.
- With Settings, Welcome, the file editor, a search field or any dialog holding the keyboard, Swarmterm refuses rather than guesses.
- **Talk to a pane by name or number:** start the dictation with "Pane 2: …" or "Pane Backend: …" (also "An Backend: …") and the text goes to that pane of the workspace in front, whichever pane has the keyboard. Numbers can be spoken as digits or words ("zwei", "two"). Your own pane names are matched first, then the titles. Names you gave are reliable; titles are not, since a program can set its own — a name that another pane also carries as its title is refused. While a pane is maximized, only that pane can be addressed. If a name fits more than one pane, or no pane, nothing is typed — Swarmterm never picks one for you — and buzzkey keeps the text on the clipboard. End the dictation with "… senden" (or "… send") to press Enter after the draft — only with **auto-Enter** allowed in Settings → Voice, in agent panes only and only if you did not type there meanwhile; plain shells always get a draft. Needs a buzzkey version that supports addressing.

While you speak, the target pane shows a **Listening…** pill. Its **Stop** button (also reachable with Tab) throws the dictation away; buzzkey's own hotkey works as before. The pill disappears when the text arrives, when you cancel, when the pane closes or restarts, and after two minutes at the latest. Older buzzkey versions dictate without the pill.

**Announce finished agents** (Settings → Voice, off by default) lets the dictation app tell you when an agent finishes or waits for your input, using the same rules as the bell: nothing for the pane you are looking at, and nothing if the fact resolved itself within a second. Only the pane title (as in its header; agents such as Claude Code set it to the topic of the conversation), the agent and the status are sent; output from the pane never leaves Swarmterm.

**Speak announcements** (Settings → Voice, off by default) lets Swarmterm say the same facts itself — "Backend: fertig." or "Backend wartet auf Eingabe." — with a voice installed in Windows (Settings → Time & language → Speech; German voices such as Hedda come with the German language pack). It works without buzzkey. Pick the voice and volume there; **Test voice** plays a sample. English voices say "Backend is done." instead. Paths and URLs in the pane title are left out.

- An announcement stops as soon as you type, focus the pane it is about, start a dictation, or press **Ctrl+Shift+M**. Swarmterm never speaks while a dictation records or transcribes — so it never dictates its own voice — and what came in meanwhile is dropped, not read out later. Announcements older than ten seconds are dropped too; at most three wait in line, and a newer one for the same pane replaces the older.
- When Swarmterm speaks, buzzkey's own announcement voice stays quiet for that event; buzzkey only fills in (if you enabled its fallback voice) when Swarmterm does not speak.

**Allow excerpts** (Settings → Voice, off by default, needs **Speak announcements**): after each Claude Code or Codex turn Swarmterm says the agent's reply instead of just "fertig" — for example "Backend: Ich habe den Login-Test repariert, alle Tests laufen. Soll ich committen?" — also for the pane you are looking at. To make that possible, the agent is asked to end every answer with a short line `<voice>…</voice>`; you see that line in the terminal, and it costs a few tokens per turn. Without the line Swarmterm quotes the first one or two sentences of the answer as "Backend schreibt: …"; with nothing speakable it says the plain status. A turn that failed is said as "Backend: Da ist leider etwas schiefgegangen, ich bin nicht fertig geworden.", a turn you stopped with Esc as "Backend: Alles klar, ich habe aufgehört."; both also land in the bell. The same stop rules apply (typing, focusing another pane, dictating, **Ctrl+Shift+M**), and a reply never talks over another announcement. Replies work for Claude Code and Codex (with its Stop hook trusted); OpenCode gets the status only. For Codex, a turn you stop with Esc is reported by Codex itself and is said as interrupted even without **Allow excerpts**, and a short pause in the middle of a turn is no longer announced as "fertig".

#### What is read

This is the contract for **Allow excerpts**:

- **Read:** only with the setting on, only for a Claude Code or Codex turn Swarmterm saw start, and only that turn's final answer — or, for Claude Code, when the turn went idle without finishing, whether its last entry is the "interrupted by user" marker (Codex reports Esc itself). Swarmterm reads it from the agent's own session file — `projects/…/<session>.jsonl` in the pane's Claude config folder, or `sessions/<year>/<month>/<day>/rollout-…-<session>.jsonl` in the pane's Codex folder (`CODEX_HOME`); the last 2 MiB of it, for at most 200 ms — and checks that it is exactly the answer the agent reported when it stopped.
- **Sent to the agent:** only a fixed instruction asking for the `<voice>` line, on each prompt while the setting is on. Nothing from your prompt or the answer.
- **Never read:** tool output, thinking, your prompts, subagent conversations, other files, or any file outside the agent's session folder (links pointing out of it are refused).
- **Never spoken:** code, tables, paths, file names, links, hashes and shell lines — also not inside the `<voice>` line. A sentence containing one is skipped whole; at most 300 characters are spoken.
- **Kept:** only the line to be spoken, in memory, until it is said (at most ten seconds in the queue) or the pane's next prompt, a restart, or switching the setting off. It is never written to disk or a log, and never sent to buzzkey, the War Room or any agent. buzzkey's status feed is unchanged: it gets "done" and "needs input" of panes you are not watching, never a reply, error or interruption.
- **Nothing is read** when the setting is off, for panes that were already running when Swarmterm started (until their next prompt), when the agent continued after a Stop hook, for a Codex pane whose Stop hook is not trusted, or when the answer is not in the file in time. In those cases only the status is announced.

**Settings → Voice** turns the endpoint on or off and can allow auto-Enter (off by default; never in plain shells, and only if you did not touch the prompt in the meantime). Only apps running as your Windows user can connect: Swarmterm opens a named pipe restricted to your account and writes its name and a fresh per-launch key to `%LOCALAPPDATA%\<app id>\voice-endpoint.json`.

### Installing buzzkey from Swarmterm

**Settings → Voice → buzzkey** shows whether buzzkey is installed, running or connected (with its version) and offers the next step: **Install buzzkey**, **Start**, **Quit**, **Check for update**, **Start buzzkey with Windows** and **Update buzzkey automatically**. Installing is always a click; the only background access is the update check below.

- Downloads come only from buzzkey's GitHub releases. Swarmterm first checks the release's signature against a key built into Swarmterm, then each file against the signed checksums, and only then installs into `%LOCALAPPDATA%\Programs\buzzkey` (no admin rights). A release that fails any check installs nothing; an update that fails half-way keeps the previous version.
- buzzkey stays its own program with its own tray icon. **Quit** asks it to close itself; older buzzkey versions are quit from their tray menu instead. Swarmterm never kills it.
- While the original whisper-key runs, Swarmterm offers nothing: both would fight over the hotkey and the microphone.
- The autostart switch is the same entry as buzzkey's own tray setting. To uninstall, quit buzzkey, turn autostart off and delete the folder.
- **Update notice.** While buzzkey is installed and connected, Swarmterm looks for a newer signed buzzkey release about 20 seconds after start and then once a day. A newer one shows a notice in the bottom right: **Update now** runs the same verified install (buzzkey is asked to quit and started again), **Later** hides it until the *next* version. Without a connection or on a network error nothing is shown.
- **Update buzzkey automatically** (in the notice and in Settings, off by default) installs new versions without asking, but never while a dictation is recording or transcribing — the update then waits a minute and tries again. A major new version (for example 1.x → 2.0) is always asked first, once; **Later** silences that version too.
- Once installed, buzzkey's hardware check (if the version has one) suggests a model; buzzkey makes the final choice on first start.

### Built-in speech recognition

Swarmterm can also dictate on its own, without buzzkey. Under **Settings → Voice → Built-in speech recognition**, download a Whisper model once (**Base**, 142 MB, is the recommended choice; **Small** is more accurate and about three times slower) and switch **Enable built-in speech** on. Only downloaded models can be selected; a model you download here is selected once it is on disk. A model is checked against a fixed checksum before it is used and stays in `%LOCALAPPDATA%\<app id>\models`; **Delete** removes it again. Recognition runs locally on the CPU — no audio leaves your computer.

Click into a pane and press **Ctrl+Shift+Space** (or the microphone in the pane header), speak, then press it again. The pane shows **Listening…** while you speak and **Transcribing…** while Whisper works (about a second for a short sentence with Base); the text then lands in that pane as a draft, exactly like buzzkey's, even if you clicked elsewhere meanwhile. The pill's **Stop** discards the dictation. Built-in speech never presses Enter. **Language** defaults to automatic detection; pinning it helps with very short phrases. Windows must allow desktop apps to use the microphone (Settings → Privacy & security → Microphone). If nothing arrives, the bell says why (no microphone, no speech recognised, model missing, …).

## Terminal essentials

- **Real PTYs with 24-bit truecolor** — agent CLIs, emoji and box drawing render exactly as in your normal terminal, and IMEs (Vietnamese Telex, CJK) work without dropped characters.
- `⌘/Ctrl + C` copies when text is selected and otherwise interrupts; `⌘/Ctrl + V` pastes — like VS Code.
- `Shift + Enter` in an agent pane (Claude Code, Codex, OpenCode, …) starts a new line in the prompt instead of sending it; plain shells treat it as Enter.
- **Paste a screenshot** into a Claude Code or Codex pane with `Ctrl + V`: when the clipboard holds an image and no text, Swarmterm saves it as a PNG under your temp folder (`%TEMP%\swarmterm-paste`, pruned after a day) and pastes its path, which the agent attaches as an image. Other panes paste text only.
- **Programs can copy to your clipboard** — nvim `"+y`, tmux `set -s set-clipboard on`, yazi and `gh` copy through OSC 52, exactly as in VS Code's terminal. Only writes are honoured: a program can never read your clipboard.
- **Click a URL** to open it in your browser; `⌘/Ctrl + click` a file path (`src/foo.ts:42:9`, `src/foo.ts(42,9)`, `File "x.py", line 42`) to open project files in the integrated editor at that line; the file is also selected in **Files**, with its folders expanded and the row scrolled into view. Hold `⌘/Ctrl` on a detected path and drag it onto another pane to insert it there (as a path, or an `@` mention in Claude Code). Paths outside the configured project retain the external-editor behavior (images and videos open in the Media tab). A relative path is looked up in the pane's folder first; if no such file exists there, Swarmterm also tries the absolute folders printed on the same line and the newest lines above it, so `out/shot.png` from a tool that announced its own folder becomes clickable too.
- **Drop a file or folder** onto a pane — from your OS file manager or from **Files** (several selected entries at once) — to insert its path, quoted for that pane's shell. While dragging from **Files** a label follows the pointer and the cursor shows what a release does: insert into a terminal, move into a folder (hold `Ctrl` to copy), or nothing; `Esc` cancels. Dragged from **Files** onto a Claude Code pane, entries become `@` mentions relative to the pane's folder (`@src/foo.ts`), so Claude attaches them; paths with spaces stay quoted.
- **Zoom the text with `Ctrl` + mouse wheel** over a terminal (shell or agent CLI): scroll up for bigger, down for smaller (8–32 px). Settings → Terminal → *Ctrl + scroll zoom* picks whether only the pane under the mouse changes (default; the pane keeps its zoom on top of the global size until the app restarts), all panes change (moves the global *Size*, saved), or nothing. `Ctrl + 0` in the focused pane resets the zoom (global mode: back to 13 px).
- **Scrollback** (Settings → Terminal) sets how many lines each pane keeps (default 5,000). Memory grows with it in every pane: roughly 12 bytes per cell, so 5,000 lines of a 200-column pane are about 12 MB and the maximum of 50,000 about 120 MB. Lowering it trims every open pane at once.
- **GPU rendering.** Every pane draws with WebGL from the moment it opens and keeps its GPU context while hidden (other workspaces, the drawer, behind a zoomed pane), so switching back is instant. The trade-off is GPU memory: up to 16 panes hold a context at once, also hidden ones. Opening a 17th pane moves the oldest one to the slower DOM renderer. A pane whose GPU context is lost stays on the DOM renderer. With 8 or more panes visible and at least 4 of them flooding output (over 64 KB/s for 3 s), the flooding panes switch to the DOM renderer to keep the window smooth, and switch back once they calm down (below 32 KB/s for 3 s).
- **Choose your shell** — PowerShell, cmd, PowerShell 7 or Git Bash — per pane, or as a default in Settings.

## Shell integration

A plain Terminal pane has no agent, so Swarmterm cannot tell when a command you typed has finished — unless your shell says so. If it emits the standard **OSC 133** prompt marks (the same ones VS Code, WezTerm, Ghostty, kitty and Windows Terminal read), Swarmterm follows each command from prompt to exit and uses that to refresh the **Git panel** when a command finishes inside the selected worktree — a hand-typed `git commit` shows up just like an agent's — and to notify you when a command that ran for more than 10 seconds finishes in a pane you weren't watching (see §Notifications). Nothing is injected into your shell: add the snippet for yours, guarded so it only runs inside Swarmterm (`SWARMTERM_SESSION` is set in every pane). If you already use another terminal's shell integration that emits these marks, there is nothing to add.

**zsh** (`~/.zshrc`)

```zsh
if [[ -n $SWARMTERM_SESSION ]]; then
  __swarmterm_precmd()  { printf '\033]133;D;%s\a\033]133;A\a' "$?"; }
  __swarmterm_preexec() { printf '\033]133;C\a'; }
  precmd_functions+=(__swarmterm_precmd)
  preexec_functions+=(__swarmterm_preexec)
fi
```

**bash** (`~/.bashrc`; bash ≥ 4.4 for `PS0`)

```bash
if [[ -n $SWARMTERM_SESSION ]]; then
  __swarmterm_prompt() { printf '\033]133;D;%s\a\033]133;A\a' "$?"; }
  PROMPT_COMMAND="__swarmterm_prompt${PROMPT_COMMAND:+;$PROMPT_COMMAND}"
  PS0='\[\e]133;C\a\]'"$PS0"
fi
```

**fish** (`~/.config/fish/config.fish`)

```fish
if set -q SWARMTERM_SESSION
    function __swarmterm_prompt --on-event fish_prompt
        printf '\e]133;A\a'
    end
    function __swarmterm_preexec --on-event fish_preexec
        printf '\e]133;C\a'
    end
    function __swarmterm_postexec --on-event fish_postexec
        printf '\e]133;D;%s\a' $status
    end
end
```

**PowerShell 7** (`$PROFILE`; the least-tested of the four — `cmd.exe` has no equivalent)

```powershell
if ($env:SWARMTERM_SESSION) {
  $global:__swarmtermPrompt = $function:prompt
  function global:prompt {
    $code = [int](-not $?)
    "$([char]27)]133;D;$code`a$([char]27)]133;A`a" + (& $global:__swarmtermPrompt)
  }
  Set-PSReadLineKeyHandler -Key Enter -ScriptBlock {
    [Console]::Write("$([char]27)]133;C`a")
    [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine()
  }
}
```

The marks are `A` (prompt drawn), `C` (command started) and `D;<exit>` (command ended); `B` (end of prompt) is optional and omitted above. The very first prompt's `D` is ignored, and a machine you `ssh` into without the snippet simply sends nothing until you are back.

### Share CPU cores across builds and tests

Open **Tasks** in the title bar to inspect running and waiting jobs. To join the shared queue, launch a command with the bundled runner from a new pane. Ordinary shell commands stay outside the queue. Follow your project's existing build rules and avoid nesting queues. The [task runner guide](task-runner.md) includes PowerShell, Command Prompt and Git Bash examples, CPU and memory figures, stopping jobs and compatibility with an existing queue.

Claude Code and Codex can discover the runner through Swarmterm MCP. The agent's shell follows its own permissions. A separate `tasks.execute` request requires **Tasks → Approvals → Review** on the desktop. Read the [agent approval rules](task-guidance.md) before approving a command. It runs under your Windows account outside the CLI sandbox.

### Builds don't freeze Windows

A CPU-heavy build or tool started in a pane (for example `cargo build` with dozens of jobs, or a test run an agent starts) used to compete at normal priority with Swarmterm, the console, the agent and the rest of Windows, so the whole machine could stop responding. Swarmterm now puts every pane in a Windows **job** that sets its CPU priority. Windows enforces the limit for every process in the pane, including ones started a split second ago, ones whose parent has already exited, and ones that try to raise their own priority. Builds still use every idle core, but your keystrokes, the agent and the desktop come first.

Choose how strict it is in **Settings → Terminal → Process priority**:

- **Strict (recommended, default):** everything in the pane runs at the **pane priority** (Below normal by default, or Low/idle), the agent included. Builds and tools below an agent run at the **build priority** (Low/idle by default), so they also yield to the agent. Nothing a pane runs can reach normal priority.
- **Agent at normal:** the shell and the agent keep normal priority; everything a recognised agent starts runs at the build priority. In a plain Terminal pane, shells and script hosts (`node`, `cmd`, `pwsh`, `python`, `bash`, …) and interactive programs (`ssh`, `vim`, `less`, …) stay normal, and the first other program with everything it starts runs at the build priority. Agents installed through npm (`node …/@anthropic-ai/claude-code/…`, `@openai/codex`, `@google/gemini-cli`, …) are recognised by their command line.
- **Off:** no limits.
- **Cap CPU per pane** (optional, off by default): a hard limit on the share of the whole machine one pane may use, even when the rest of the CPU is idle.

Changes apply at once to running panes; lifting a limit (switching to Off, or opting a workspace out) raises the pane's processes back to normal. A workspace can opt out from its **⋮** menu (**Lower build priority**, checked = on; the opt-out is saved with the workspace).

Known limits: programs that Windows starts on a pane's behalf outside the pane are not covered: processes created through WMI (`Win32_Process.Create`), scheduled tasks and services, out-of-process COM servers, and anything opened through Explorer (`start` of a document or URL hands it to Explorer). A terminal host from a build before process priority that still runs after an update keeps its own panes unlimited until they exit; new panes go to the current host. In **Agent at normal** mode, the programs a Node-based agent starts directly (its shell tool, for example) stay normal; what they start runs at the build priority. A program your shell profile starts in the first instant of a new pane that already sits in a job of its own (a Node tool, for example) cannot be put into the pane's job: Swarmterm sets its priority by hand and resets it twice a second, but it is not stopped when the pane closes.

### What panes inherit

Panes, command routines and the other programs Swarmterm starts (git, editors) start with a copy of Swarmterm's own environment, minus variables whose names follow common secret patterns. Agents that log in through their own configuration folders (the usual `/login`, and Swarmterm accounts) are not affected. What Swarmterm no longer passes on is everything else it happened to be started with: API keys, tokens and passwords such as `FOO_API_KEY`, `GITHUB_TOKEN`, `DB_PASSWORD`, `PGPASSWORD`, `SENTRY_DSN` or `AWS_SECRET_ACCESS_KEY`, and any variable whose value is a URL with a user name or password in it (`HTTP_PROXY=http://user:pw@proxy`). Provider settings such as `AWS_REGION`, `AWS_PROFILE`, `ANTHROPIC_BASE_URL` or `OPENAI_BASE_URL` pass. If an agent authenticates through such a variable (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`, `GEMINI_API_KEY`), add it to the allowlist below. The filter matches names (and credential URLs) only, so a secret under an unremarkable name still passes; use **System variables only** to be sure. A variable your shell profile sets inside the pane is unaffected.

Configure it in **Settings → Terminal → Environment**:

- **Pass secrets from Swarmterm's environment to panes** (off by default): on passes everything unfiltered, as older versions did.
- **Filter**: **Hide secrets** drops only secret-looking names; **System variables only** keeps just the Windows variables a shell needs (`PATH`, `SystemRoot`, `TEMP`, `USERPROFILE`, `ProgramFiles`, `PROCESSOR_*`, …) plus `__PSLockdownPolicy`, the proxy variables `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` (without credentials) and certificate variables (`SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, …), so tool variables are dropped too.
- **Always pass these variables**: names that always pass in either filter, one per line or comma-separated, case-insensitive; `MY_TOOL_*` matches a prefix. Use it for a key a tool in a pane really needs, or for `HTTP_PROXY` with credentials (and, under **System variables only**, `AWS_PROFILE` or `ANTHROPIC_BASE_URL`).

Changes apply to the next pane or routine that starts; running panes keep the environment they started with. The setting is saved, so panes restored at startup use it too; only the first start after upgrading from a version before 1.26.0 uses the default filter (secrets hidden, no allowlist) until Settings saves your choice. Git operations, **Open in editor** and the other helper programs Swarmterm starts get the same filtered environment. Files and links opened in their default Windows application are the exception: Windows starts that application, and it may see Swarmterm's full environment.

## Settings, tray and quitting

**Settings** (from the navbar) covers appearance, terminal font and default shell with a live preview, the status line templates, and the full shortcut list — these preferences persist between launches.

**Setup.** Settings → **Setup** lists what Swarmterm added to Claude Code and Codex so panes can report their state, show the status line and reach the War Room: the hooks, the Swarmterm MCP entry and the status line, each with its state. Swarmterm writes nothing for a CLI that is not installed; entries it added earlier are still kept up to date, even when it cannot find that CLI itself. Install one while Swarmterm runs and its entries are added the next time the composer opens, a pane of that agent starts, or you press **Check again**. Your own status line is kept, and an entry you switched off under Settings → MCP shows as switched off. Only a real failure, such as a configuration file that cannot be read, puts one *Agent setup needs attention* entry in the bell. It names the first problem; this page shows all of them.

Claude Code on Windows runs the status line through **Git Bash**, and before version 2.1.139 also the hooks. Without it they would fail in every Claude Code session, also outside Swarmterm, so Swarmterm leaves them out (and takes out the ones it added before) until Git for Windows is installed. With Claude Code 2.1.139 or newer the hooks need no shell at all: Swarmterm writes them so that Claude Code starts `swarmterm.exe --hook` directly, and they work without Git Bash; only the status line still waits for it. Swarmterm asks `claude --version` once per installed Claude Code to decide, and switches the entries over by itself at the next pane start when Claude Code is updated or downgraded. It checks the `claude` it starts in panes; a `claude` you reach only through a shell alias or your own wrapper script is not checked. Setup then shows *Needs Git Bash* with a link and the install command to copy (`winget install --id Git.Git -e`); Swarmterm never installs anything itself. After installing, press **Check again** — no restart needed. When Git Bash is installed somewhere Claude Code does not look by itself, Claude panes get `CLAUDE_CODE_GIT_BASH_PATH` pointing to it; a value you set yourself is always kept. Below the integrations, **Prerequisites** lists Git, Git Bash, winget, Node.js, npm and Python with where each was found.

Programs installed while Swarmterm runs are found without a restart: new panes, the agent list and Setup read the current Windows PATH (machine and user) and add its new folders after the ones Swarmterm started with, plus `%USERPROFILE%\.local\bin` where the Claude Code installer puts `claude.exe`.

**Closing the window hides Swarmterm to the tray** and everything keeps running; tray → **Quit** is what actually exits. Launching a second copy just focuses the window you already have. On Windows, closing a pane kills the entire process tree it started — no orphaned build servers.

**Diagnostics.** Settings → Terminal → Diagnostics has **Write a dump when the window stops responding** (off by default); its description shows the folder the files are written to. See *Swarmterm stopped responding* under Troubleshooting.

**Terminal host.** Settings → Terminal → **Run new panes in the terminal host** starts new panes in a separate background process, `swarmterm-host.exe`, instead of inside Swarmterm. It is on by default; turn it off to run new panes inside Swarmterm again. Panes that are already open keep running where they started, so you can switch at any time. If the host cannot be started, new panes open inside Swarmterm as before and the setting shows why. The installer ships `swarmterm-host.exe` next to the app, but Swarmterm never runs it from there: it first copies it to a folder for that build under `%LOCALAPPDATA%\<app id>\host\` and starts it from the copy, so an update can always replace the installed file. After an update, panes that still run on the old build's host stay there until they are closed (you can reopen them as usual), new panes go to the new build's host, and the setting says so. Once the old host has no panes left it ends after ten minutes, and its folder is removed the next time Swarmterm starts. Source builds use `swarmterm-host.exe` from the build folder after `cargo build -p swarmterm-host`.

Hosted panes keep running if Swarmterm crashes or is ended from Task Manager.
When a workspace reopens, automatically or by hand, Swarmterm reconnects to
its running panes. You see the previous output again, full-screen programs
such as Claude Code repaint, and agents keep their Swarmterm connections.
A dim line *older output is not available* marks history beyond the host’s
limit of 512 KiB per pane. Running panes that no saved workspace knows are
closed shortly after startup. Switching the host off before restarting
Swarmterm also closes surviving panes at startup. Swarmterm stores pane IDs
with saved workspaces only while the host is on.

**Quit and keep terminals running.** When panes run in the terminal host, **Quit** (tray menu) asks *Keep terminals running?* **Close all** (the default, also on Enter in the dialog) closes every pane cleanly as before. **Keep running** quits Swarmterm but leaves the hosted panes running in the background; on the next start they are taken over like after a crash. Panes running inside Swarmterm close either way, and **Cancel** or Esc keeps Swarmterm open. Without hosted panes Quit does not ask.

## Editions

Swarmterm GN comes in two editions: **Swarmterm GN** and **Swarmterm GN Corp**
for organisations. Corp has bypass launch modes and War Room execute by agents
locked, the environment filter always on, and no buzzkey installer or speech
model download (Settings → Voice hides the buzzkey section and the download
buttons; your administrator provides models). The edition is shown in the title bar and, for Corp, at the top of
Settings. Both can be installed side by side with separate settings. Full
comparison: [Editions](editions.md).

## Updates

Swarmterm GN never updates itself and makes no update checks. New versions are
installers from this fork's [GitHub Releases](https://github.com/apoOooh/swarmterm-gn/releases)
(or your IT's software distribution); install one over the existing version.
Swarmterm GN is an independent project; releases of the original Swarmterm do
not apply to it.

## Telemetry

Swarmterm GN sends no telemetry or usage data.

## What your agents can do

Swarmterm provides a per-pane MCP connection while the pane is live. It enrolls supported clients such as Claude Code, Codex and Qwen Code automatically when permitted. Check the profile under **Settings → MCP**. For other MCP clients, see the manual connection hint in War Room and the [agent coverage table](task-guidance.md#coverage). Enrolled agents can drive Swarmterm themselves: **open a web preview** beside their own pane, **spawn / list / remove worktrees** to hand tasks to fresh parallel agents (removal refuses uncommitted changes), and use the **War Room** — list peers, message them in probe or execute mode, read their inbox and reply, wait for a peer to need input or finish (`wait_peer`) and peek at what its screen shows (`read_peer`). An execute hand-off to a peer that is sitting on a prompt is refused until that prompt is answered — the sender is told to wait first. Agents can send a War Room execute message only when **Settings → Terminal → Agent safety** allows it (off by default). Spawned workers inherit Bypass/YOLO only when the second Agent safety switch allows it (off by default).

On a managed computer your administrator can switch any of these abilities off (and others: the web preview, command routines, buzzkey installs, speech-model downloads, the MCP server, the environment filter). Such controls are greyed out with **Managed by your administrator**, and the top of Settings lists the active policies. Details for administrators: [Administrator policy](admin-policy.md).

War Room abilities only work for panes you dragged into a room, worktree abilities only in workspaces with isolation enabled — and removing a pane from a room revokes its access instantly.

## Team package

A team package bundles shared rules, skills and command guards for agent CLIs
(Claude Code, Codex and others) together with an `install.mjs` script in its
root folder. Swarmterm brings no package of its own: you point it at yours in
**Settings → Terminal → Team package**.

1. Enter the source: an `https` Git URL or an absolute local folder, then
   **Save**. SSH URLs, URLs with a user name or token, and network paths are
   not accepted; private repositories use your system's Git credential helper.
2. **Check** fetches the package and runs its `check`, which changes nothing.
3. **Install…**, **Update…** and **Remove…** first show the script's
   `--dry-run` preview, with the commit of a Git source. The preview already
   runs the package's script, which is asked to change nothing; the real run
   starts only when you click **Run**. Use only sources you trust. If the package changed after the preview (a new
   commit, an edited file), the run is refused and you preview again.

The script never runs in your source folder: before every preview and run,
Swarmterm copies the package into a folder of its own and runs it there, so a
file the script writes next to itself lands in that copy, and an edit to the
source while the script runs cannot reach it. The source folder itself must
not be a link or junction, contain no links, and must not overlap
Swarmterm's own data folder. The copy leaves out the `.git` folder in the
package root, so the script cannot rely on Git metadata or on files outside
the package (for example `../shared`), and a file it writes next to itself
is gone at the next preview. Limits: 256 MB and 20,000 files.

Node.js must be installed. Without access to the source you get a message and
nothing changes. If the package adds Codex hooks, approve them in Codex with
`/hooks`; Swarmterm never does that for you. Changing or clearing the source
discards Swarmterm's own copy of a Git source (a local folder is never
touched); what the package installed stays until you run **Remove…**.
An administrator can lock this feature (`DisableTeamPackage`); the Corp
edition does not include it.

## Swarmterm MCP

The top of **Settings → MCP** has one switch per agent and account for Swarmterm's own server (War Room, browser and worktree tools). On is the default. Off removes only Swarmterm's entry from that profile's configuration and keeps it from being written again; restart running panes afterwards. A server of your own that happens to be called `swarmterm` is never changed. **Details** shows the configuration file and the server address. For Claude Code and Codex the entry starts a small helper, `swarmterm.exe --mcp-stdio`, which forwards to the Swarmterm the pane runs in; in a terminal outside Swarmterm it offers no tools, so the agent shows no failed server there. An entry written by an older version is replaced at the next start.

## MCP catalogue

Open **Settings > MCP** and choose a Default account or a named Claude Code or Codex profile. The catalogue offers Playwright, GitHub, Context7, Filesystem, Memory, Sequential Thinking and Fetch. Each entry links to its official documentation and lists its requirements.

Choose **Add configuration** to add the server to that account's CLI configuration. Start a new pane using the account to load it. **Configured** means the definition is present; check the agent CLI to confirm connectivity. A different existing definition appears as **Existing configuration** and remains untouched. Use the agent CLI to change or remove existing servers.

For **Filesystem**, choose between one and sixteen existing absolute directories, or enter one directory per line. The server can read and write within those directories. Paths containing shell metacharacters are rejected. **Playwright** uses headless mode, so it does not open a browser window.

GitHub and Context7 authentication happens separately in the agent CLI. Swarmterm has no token fields and stores no MCP credentials. Adding a definition does not install or start a server. When the CLI first starts a local server, `npx` or `uvx` may download its package; install the listed runtime separately if it is missing.

## Keyboard shortcuts

Settings > Keyboard Shortcuts lists app actions and their current bindings.
Click a binding button and press a modifier chord to record a replacement.
Unbind removes it; Reset restores that action's default, and Reset all shortcuts
restores every default. Conflicts are rejected, including a reset whose default
is already used by another action. Escape cancels recording. Copy/paste, reload
and Windows close-window chords stay reserved. The table below shows defaults.

Custom actions combine up to 16 app-action steps and workspace recipes. Give an
action a name, add steps in order, save it, then run it or assign a shortcut.
A recipe accepts 1–12 comma-separated agent IDs (`terminal`, `claude-code`,
`codex`) and an optional folder. Recipe panes start on the Default account;
recipes saved with the removed Auto accounts option load the same way. An
empty folder uses the
current workspace or composer folder. All recipe folders and agent availability
are checked before any workspace is created. Recipes store structure, not shell
commands, prompts, terminal output or credentials.

Bindings and up to 24 custom actions persist locally. Rebinding an app shortcut
releases its old chord to the terminal. Holding a chord does not repeat the app
action or send its control bytes to the shell. Editor actions apply only while
the file editor owns the keyboard.

| Shortcut | Action |
|---|---|
| `⌘/Ctrl + B` | Show or hide the sidebar |
| `⌘/Ctrl + Shift + E` | Open and focus the Files tree |
| `⌘/Ctrl + S` | Save the focused file |
| `⌘/Ctrl + Shift + V` | Cycle Editor / Split / Preview (Markdown, SVG, HTML) |
| `⌘/Ctrl + Shift + B` | Toggle broadcast input |
| `Alt + Click` | Add or remove a pane from the broadcast group |
| `Esc` | Leave broadcast mode · close Settings |
| `⌘/Ctrl + Enter` | Create the workspace from the composer |
| `⌘/Ctrl + C` · `⌘/Ctrl + V` | Copy (when text is selected) · paste |
| `⌘/Ctrl + Click` | Open a file path in your editor, at that line, and select it in Files |
| `⌘/Ctrl + F` | Find in the focused editor/Markdown preview or terminal |
| `⌘/Ctrl + Shift + Enter` | Maximize / restore the focused pane (also the header button or a double-click on the header). Hidden panes keep running; focusing one from the sidebar restores the layout. While maximized the pane header gets a violet bottom border, the restore button turns violet and shows how many panes are hidden (`+N`), and the sidebar marks the maximized row (violet edge and icon), dims the hidden rows (crossed-out eye; their status dots stay bright) and shows a *Maximized* badge on the Terminals heading |
| `⌘/Ctrl + Shift + D` | Move the focused pane to the drawer (keeps running; click it in the sidebar to restore) |
| `⌘/Ctrl + Shift + Space` | Start / stop a dictation with built-in speech recognition (only while it is enabled; without its model on disk the bell says so) |
| `⌘/Ctrl + Shift + Backspace` | Clear the pending input line of the focused terminal (e.g. after a submit hook refused a prompt). Agents get one Ctrl+C, shells their line-kill; a second press within 2 s is ignored so an agent never quits |
| `Ctrl + mouse wheel` | Zoom the terminal text (pane under the mouse or all panes, see Settings → Terminal) |
| `⌘/Ctrl + 0` | Reset the terminal text zoom (not claimed while wheel zoom is off) |
| `⌘/Ctrl + Shift + J` | Jump to the next pane needing attention (longest-waiting blocked → done → working → idle) |

On macOS the modifier is `⌘`, which deliberately leaves `Ctrl + B` to the terminal for tmux.

## Troubleshooting

- **The bell says "Agent setup needs attention"** — Swarmterm could not add its hooks, MCP entry or status line to an agent's configuration, usually because `settings.json`, `.claude.json` or `config.toml` is not valid JSON or TOML, or because `CLAUDE_CONFIG_DIR` points to a folder that does not exist. Settings → Setup shows the reason. Fix the file or the variable, then press **Check again**.
- **An agent is missing from the composer** — its CLI isn't on your `PATH`; install it and reopen the composer. A default or template that assigns it uses those slots for plain terminals meanwhile, and picks the agent up again once it's installed — unless you edit and save that default or template before then.
- **A War Room message never arrived** — look for the pill in the pane or `⏸N` on the room tab: it's held behind an unsubmitted prompt line, or the agent is working / sitting on a prompt (the pill says which). Press Enter or click "Deliver now" for a typing hold; answer the prompt or wait for the agent to finish otherwise.
- **An agent says its execute was refused** — the target pane is blocked on a permission or question; answer that prompt (or let the sending agent `wait_peer`) and the hand-off goes through on re-send.
- **A control says "Managed by your administrator"** — your organisation set an [administrator policy](admin-policy.md); it cannot be changed in Swarmterm. Ask your IT department.
- **An agent says execute is disabled** — **Allow agents to run prompts in other panes** (Settings → Terminal → Agent safety) is off, the default. The agent should use probe; turn the setting on only if you want agents to run prompts in each other's panes.
- **A War Room send was refused for a "control character"** — the message contained an escape code or other terminal control byte, which Swarmterm never types into a pane (it could break out of the paste and run as keystrokes). Resend as plain text; quote escape sequences as the literal text `ESC[…` instead.
- **An agent says it isn't in the War Room** — its pane was removed or restarted; drag it back in.
- **A path on a network share isn't clickable** — by design, unless the pane was started on that share, so that printed text cannot make Windows sign in to a server. Mapped drive letters and WSL folders work everywhere. After `cd` to another share, relative paths and handoffs still use the last allowed folder.
- **A relative path isn't clickable after `cd`** — a PowerShell quirk; absolute paths (everything agents print) still work.
- **The app disappeared** — it's in the tray; click the icon to bring it back.
- **Swarmterm stopped responding ("not responding" in the title bar)** — Swarmterm logs every freeze of 2 s or more as one line (time and duration, no content) in `%LOCALAPPDATA%\<app id>\diagnostics\ui-stalls.log`; that is always on and stays on your computer. For a freeze that keeps coming back, turn on Settings → Terminal → Diagnostics → **Write a dump when the window stops responding**. The next freeze of 4 s or more then saves a small dump (`ui-stall-1.dmp` to `ui-stall-3.dmp`, oldest replaced) in the same folder. A dump can contain terminal text, so attach it to a bug report only if you are comfortable with that; Swarmterm never sends it anywhere. Turn the switch off again afterwards. If it is greyed out, your organisation turned dumps off.

## Known limits

- **Terminal output, previews and unsaved editor buffers are transient.** Saved workspaces restore the pane layout and known agent conversations; they do not restore every running process or open file tab.
- **Eight visual styles** — VS Code Dark Modern plus all seven Astera themes; terminal fonts remain a separate preference.
- **War Room membership doesn't survive a pane restart** — re-drag the pane.
- **Codex panes get `--no-daemon` only when the start line runs Codex directly**: `codex` or `codex.exe`/`.cmd` found on PATH, in a pane created as a Codex pane. A full path (Swarmterm checks only the Codex on PATH for the flag), a wrapper such as `npx codex` or `cmd /c codex`, or a plain terminal where you type `codex` yourself starts without it; add `--no-daemon` to such a line by hand if that Codex supports it.
- **The preview column has no devtools, zoom, tabs, or per-terminal cookie isolation**, and a failed page shows the platform's own error view.
- **Terminal search covers the visible scrollback only** — matches beyond xterm's own buffer, and search-and-replace, aren't available.
- **Windows x64 only** — this fork does not support macOS or Linux releases.
- **Claude Code hooks are written at every launch** — the `swarmterm --hook` entries in `~/.claude/settings.json` are re-checked on each boot (no write when nothing changed; your own hooks are left alone). The installed app always points them (and the status line) at itself, which also repairs entries left by a moved or deleted Swarmterm binary — if every Claude Code tool call reports `swarmterm.exe: No such file or directory`, restart Swarmterm and then the Claude sessions. A development build (`npm run tauri dev`) never takes these entries over from an installed Swarmterm that still exists.
- **`claude` started by hand in a plain Terminal pane gets no coloured dot or pane highlight** — only panes created as Claude Code agents are wired to the hooks.
- **After Esc (interrupt) a Claude Code pane can read "working" for up to 30 s** — Claude fires no Stop hook on an interrupt, so the working signal has to time out before screen reading takes over again.
- **Find widget with regex on shows "Invalid regex" while you type** — a pattern that does not parse yet (for example `foo(`) reads **Invalid regex** in the counter and clears the previous highlights until the pattern is valid again. Toggle regex off to search it as literal text.
- **Any program in any pane can overwrite the clipboard via OSC 52** — like VS Code, there is no per-pane gate. Reads are refused and empty writes never clear it; copies larger than 1 MiB are ignored.
- **Shell integration is opt-in** — a hand-typed command in a plain Terminal pane is only noticed if that shell emits OSC 133 marks (§Shell integration). Nothing is injected, `cmd.exe` cannot do it, and an interrupted command that redraws the prompt without a `D` mark is simply forgotten.
- **The explorer's root folder can't be renamed while its tree is open** — live refresh holds one handle on the root (and the repo's `.git` metadata), and Windows refuses to rename a folder with an open handle. Everything below the root renames and moves freely. Close the explorer for that root (or quit from the tray) to rename the root itself. During very heavy churn (a large `npm install`) the tree re-reads its open folders once things go quiet, because Windows may drop individual change events.
- **Built-in speech recognition runs on the CPU only** — no GPU acceleration yet; larger models (Small, Large v3 Turbo) take several seconds per sentence. One dictation runs at a time, and a recording stops after two minutes.
- **Hosted panes** survive a crash or **Quit → Keep running**. If the host itself exits or you choose **Close all**, reopening a workspace starts fresh processes and resumes available agent sessions. A hosted pane whose workspace stays closed at startup keeps running unseen until you open that workspace.
- **What a taken-over pane loses** — its War Room membership (drag it in again) and a dictation that was in progress. If another program took Swarmterm's previous connection port in the meantime, the agent in it shows `mcp offline` until it restarts — and keeps sending its pane token to that program, which could use it to act as that pane toward Swarmterm. Only a program running under your own account can do this.
- **Panes opened in the first seconds after a restart may start without MCP** — on startup Swarmterm waits up to 10 s for its previous connection port to become free (so agents in taken-over panes reconnect). A pane created during that wait starts without `SWARMTERM_MCP_URL`, so its agent has no Swarmterm tools (War Room, preview); restart that pane once Swarmterm is up.
- **Claude Code's cursor can lag after a resize** — Claude draws its own cursor block and only redraws it on the next keystroke, so right after dragging a window or pane edge the old block may stay visible. Output and prompt are correct; press any key to refresh.
- **Images and documents over 32 MB open outside Swarmterm** — the in-app viewer serves a file without range requests in one piece, and the webview copies that answer on the window's own thread, so a larger file would freeze the window while it loads. Such files show **Open in default app**; videos stream in parts and play at any size.

## Astera themes

Settings → Appearance includes Vega, Orion, Umbra, Aurora, Antares, Quasar and
Sirius from Astera, alongside the original VS Code Dark default. Each preview
uses its own palette. A theme also changes UI fonts, density, corners and shadows.
Switching themes keeps running shells and terminal scrollback intact. Terminal
font preferences remain separate.


## Account profiles

Open **Settings > Accounts** to see login status, plan and the percentage **used** in each 5-hour and 7-day window. Hover over the bar for the reset and sample age. An expired window disappears. A local login check can tell you whether the CLI has credentials, but only the provider can confirm access.

Claude usage comes from the status line, Claude integration or provider checks for pooled accounts. Swarmterm reads Codex usage from recent session logs. It checks the main Codex quota separately from other buckets. Resuming an old conversation can update its original log folder. Copied messages don't count as new usage for the destination profile. After a login change or when the latest logs have no reliable quota, you may see unknown usage until another turn.

Choose **Add account**, pick Claude Code or Codex, confirm the suggested name (a dedicated configuration folder is optional under **Advanced**; blank creates an isolated one), then **Continue & log in**. A terminal opens with the CLI's own login; once it finishes the card turns green. The **⋯** menu on a card offers log in again, rename, show folder and remove. The **Default** account uses the CLI's existing configuration; its **⋯** menu offers log in again and rename (it has no folder of its own to show or remove). The new name appears wherever that account is listed; saving an empty name restores "Default".

A named Claude Code profile has its own configuration folder, so Swarmterm carries two things over from the Default account each time a pane starts with that profile: your own status line (if Default uses one that is not Swarmterm's) and your user-level MCP servers. Both are only added, never overwritten: a status line you set for the profile itself stays, and so does a server the profile already defines under the same name. A server you remove only from the profile returns on the next pane start; remove it from Default as well.

Your hooks and your `permissions.deny` and `permissions.ask` rules come along the same way, so a guard or block you set up in Default also protects sessions under the profile. Swarmterm never copies `permissions.allow` or any other setting: a profile is never allowed more than Default. The profile's own hooks and rules stay untouched. If you change or remove a hook or rule in Default, the copy Swarmterm added to the profile follows on the next pane start. Sessions already running keep the hooks they started with.

Choose **Log in** to open a regular terminal pane running the CLI's own login command with that profile's configuration. Complete the normal login flow there. Swarmterm never asks for passwords or stores access tokens; credentials remain in the CLI's configuration files. CLI login flows may request that you visit a URL outside Swarmterm.

In the workspace composer, each supported agent has an account selector. Pick a fixed profile for every new pane of that agent, or (Claude Code) an account pool. The workspace keeps this choice: a pane split off later uses the fixed profile or pool. With the Default account selected, a split pane takes the account of the pane it was split from, when both run the same agent. Saved workspaces keep the choice too. Resumed conversations keep the account that owns them. The sessions dialog can filter conversations by account.

Pane headers and the terminal list show account names. Changing the account from a pane header restarts that agent under the selected profile and carries the current conversation along (see Sessions across subscriptions). It starts a fresh conversation only when there is nothing to carry yet (no known session, or one that has not had a turn, such as a pane just split off) or the pane runs another agent than Claude Code or Codex. Saved workspaces retain each pane's profile and exact session reference together.

Removing a profile leaves its configuration folder and credentials on disk, and currently running panes keep running. If a saved workspace references a removed profile, restore reports the missing account and starts that pane fresh with the Default account; it never resumes the old account's conversation under another profile.

### Sessions across subscriptions

Each subscription keeps its own session history, so by default a conversation started under one subscription can't be resumed under another. There are two ways around that:

- **Switch a running pane.** Click the subscription label in a Claude Code or Codex pane's title bar and pick another subscription. The conversation is copied to that subscription and the pane resumes it there. An idle pane without a session can switch immediately. A Claude Code pane without a turn yet has nothing to copy, so it simply restarts on the other subscription. After the first turn Swarmterm requires the transcript before switching. If it is missing, or Swarmterm cannot tell whether the conversation had a turn (for example after an app restart), the pane stays where it is. Codex always needs the transcript. While the agent is working, waits for your answer, still has subagents running, or there is unsent text in its input box, the switch is queued instead: the label shows it ("Work → Private") and its tooltip says what it is waiting for. It happens by itself once the pane is done, also while you are looking at another workspace, and the copy then includes the last turn. A pane that is not shown (in the drawer, behind a maximized pane) switches once it is shown again. Pick another subscription to change the target, or the current one (or **Cancel pending switch**) to cancel it. Restarting the agent can end background commands. Automatic pool moves wait for detected jobs. While it waits for subagents or unsent text, the menu also offers **Switch now** (ending the subagents or discarding the text), for when you accept that or the wait is wrong, for example a hint in Claude's input box read as text. Subagents are only known from Claude Code 2.1.139 on. It never skips a running turn or an open question. The original copy stays where it was, so the two continue independently from then on. If the copy fails, the pane stays on its current subscription, its label turns red with the reason, and the bell says why.
- **Switch after a limit.** When Claude stops at a verified limit on a fixed account, pick another account once. Leave the automatic retry countdown on screen. Swarmterm waits for background work, drafts and real questions. Choose **Switch now** only if the listed work can stop. In full-conversation mode, Swarmterm asks Claude to continue the interrupted turn once it verifies the resumed conversation. Typing in the pane takes over from automation. If you see **Check the conversation before continuing**, check the last turn before sending anything.
- **No resume question after a switch.** Claude Code asks whether to resume a large or older session from a summary or in full. After a switch, Swarmterm resumes the full conversation without that question. To get the question back (a summary uses less of the new subscription's limit), choose **Let Claude Code ask** under **Settings > Terminal > Subscription switch**. It only affects the restart a switch causes; resuming elsewhere is unchanged. This relies on settings of the installed Claude Code version; if a version ignores them, the question simply appears as before.
- **"This session belongs to another account".** Claude Code may ask to copy a conversation to a different login. In full-conversation mode Swarmterm checks the login and organization against the destination profile, the carried session and the live menu before answering. The CLI may show just an email address. Swarmterm still checks the account and organization identifiers before each key. A cross-organization confirmation can share the conversation and files Claude read with the destination organization, whose admins may be able to read them. If Swarmterm cannot verify the recipient or the prompt changes, review the question yourself. Choose **Let Claude Code ask** to answer both prompts manually.
- **Resume sessions.** In the desktop composer, select the folder, then **Search all sessions**. Filter by agent and account or search the titles. Shared histories appear under each account that has them. Select a row to choose where to launch it. If the owner is unknown, choose an account explicitly. Swarmterm verifies the selected history again before launch. If a copy to another subscription fails, the workspace stays in the composer. Use **Go to pane** for a conversation that is already open.
- **Share everything (Claude Code).** Turn on **Settings > Accounts > Share Claude Code sessions between all subscriptions**, and optionally include the Default subscription. Every subscription then sees and can resume every session, including in Claude Code's own `/resume` list. Swarmterm merges each profile's session folders into one shared store and keeps each original next to it, renamed `projects.pre-share-…` / `file-history.pre-share-…`. Close that subscription's panes before switching the setting, because Windows won't move a folder that's in use. Turning it off gives every subscription a full copy of the shared store.

Codex sessions can only be copied one at a time. Codex may refuse a session from another OpenAI account; if it does, it reports the error in the pane.

### Account pools

An account pool is an ordered list of your Claude Code accounts. A pane in a pool moves on to the next account by itself when its current one nears a usage limit, and continues the same conversation there. Pools are opt-in: nothing rotates until you create a pool and put a pane into it.

**Terms risk.** Anthropic's usage policy may treat using several accounts to get around usage limits as a violation, and accounts involved may be suspended. Swarmterm only switches between accounts you added yourself, and you take that risk knowingly; the reasoning is recorded in `docs/decisions.md` (2026-12-11). Before the first pool Swarmterm shows this once and asks you to confirm.

**Create a pool.** In **Settings > Accounts**, under the Claude Code group, choose **Create pool**. Give it a name, add accounts (Default and your Claude Code profiles) and put them in order with the up and down buttons; a pane moves to the account after its current one, wrapping round. Codex accounts cannot be added to a pool. Set the five-hour and weekly thresholds from 50% to 99% used. New pools start at 85% for five hours and 95% for the week. Existing pools keep their five-hour setting and start at 95% for the week. Choose what happens when every account is used up: **Wait for the reset and continue**, or **Notify me only**. Each pool card shows a dot per account (green available, grey not known yet, red at its limit, logged out or gone; hover for the reason and when it is free again), plus **Edit** and **Delete**. An account blocked after a hard limit is listed on the card with its time and **Clear limit**, for a limit that lifted early. An account may be in several pools; its usage and limit state are shared by every pool and pane.

A profile pointing to the Default folder cannot be a separate pool member. Use **Default** for that folder. If another device edits or deletes the pool while you have it open, reopen the editor to review its current settings.

**Use a pool.** Pick **Pool:** and the pool's name in the workspace composer's account selector, or open a Claude Code pane's account menu and pick a pool under **Pools**. If the pane's account is not in the pool, it switches to the pool's first free account the usual way (see Sessions across subscriptions). **Leave pool** keeps the current account. Picking a fixed account in the same menu also leaves the pool; to move to another account inside the pool, use **Switch now**.

**What happens near the limit.**

Swarmterm checks each window separately. If a window resets within 20 minutes, it no longer triggers a move. A weekly limit can still trigger a move while the five-hour window is about to reset. If a hard limit will reset within 20 minutes, **Wait for the reset and continue** lets the same account recover. **Notify me only** leaves continuation to you.

1. **Preparing** (amber): Swarmterm asks the agent once to wrap up and write a short handoff note for the next session into the handoffs folder named in that notice. Nothing is interrupted; the agent finishes its turn. The request needs a tool call of the agent or an empty input box. If neither comes within 3 minutes, for example because of unsent text in the box, the pane still moves once it is idle, and a notification says that the agent could not be told.
2. **Waiting for idle** (amber). The switch waits for the current turn, questions, subagents and drafts. The chip explains what is holding it. If you join a pool while Claude Code shows a recognized automatic retry countdown, you can leave the timer alone. An idle pane with an empty composer can switch without pressing Esc. Automatic moves also wait for detected background work, including helpers waiting on a command. There is no forced timeout for a long-running job. Choose a manual switch only if the job can stop. After 15 minutes a stale agent state can clear only when the live composer is visibly empty. A draft, queue, open dialog, typing or hidden pane still holds the switch.
3. **Switching** (blue). Swarmterm checks the destination again before publishing the copy, restarts the agent and waits for the expected conversation to resume. A missing transcript or conflicting copy stops the switch. A wrap-up request does not guarantee that the agent saved notes. If continuation cannot be confirmed, check the pane before sending another prompt.

If a fixed account hits its limit and you then join a pool, Swarmterm
remembers which conversation was interrupted while the app stays open.
In full-conversation
mode it can answer the verified copy prompts on the PC while your phone stays
in Chat. It asks Claude to continue once. Other idle conversations on the
same account stay idle.

If no other account is free, the pane can continue working until it hits a hard limit. **Wait for the reset and continue** schedules a check at reset, including after sleep or a verified restart. After Swarmterm restarts, a surviving pane stays in its pool. Swarmterm reads which conversation it has open from Claude Code's own live record, usually within seconds. Until that is known it withholds automatic continuation and account changes. If your Claude Code version keeps no such record, send a message in the pane. **Notify me only** leaves the next step to you. Claude Code has its own automatic continuation setting. A native retry countdown or a new turn can take over, so Swarmterm avoids sending a duplicate. It leaves usage-credit purchases and the CLI's automatic continuation preferences to you.

**Header.** On the phone, check both usage windows in the header and open session controls for the most recent pool trigger. The header shows the current account’s usage, which may differ from the account that triggered the move. A pooled pane's account label reads `Pool › Account`, and a chip beside it shows the phase (Preparing, Waiting for idle, Switching, Resumes HH:MM, Paused, No free account). The **Subscription usage** item (`5h 72% · 7d 40%`) shows the current account's numbers in any Claude Code or Codex pane that has a sample; hide or move it in the header layout settings.

**Menu.** While pooled, the account menu also offers **Switch now** (skip the wrap-up and the threshold; still waits for idle, never interrupts a turn), **Skip** and the account's name (pass over the next account this cycle), **Pause rotation** / **Resume rotation** (for this pane), and **Cancel wait** while it waits for a reset. When there is no account to move to, Switch now and Skip are greyed out and say why (the account was just left, skipped this cycle, or every other account is full). Pausing suspends queued automatic moves. Resuming checks the destination again. A switch already committed can still finish.

**Notifications.** **Settings > Notifications > Account pool** has a switch each for a switched account, all accounts used up (also covers "no free account" at the threshold), and resumed after reset. The notification center always records them.

**Limits.**

- Only the 5-hour and weekly limits rotate. Model-specific limits (Opus, Sonnet), API rate limits ("Request rejected (429)", "Server is temporarily limiting requests"), login, billing and server errors never trigger a switch.
- For pooled profiles Swarmterm also checks usage with Anthropic using the profile's existing access token, even with no open pane. The provider totals may include other devices. A missing or delayed reading does not establish that capacity is available.
- Codex supports usage display and manual account changes. Automatic pools are for Claude Code.
- Corp and **DisableAccountPool** hide pools and prevent rotation. Deleting a profile while locked leaves the pool file untouched. On the next unlocked read Swarmterm removes references to deleted profiles.

## Remote control pilot

Remote control is off by default. You need the standard Windows edition,
a running gateway and an authorized Rudelbruder account. Use a trusted phone.
**The phone can read private terminal output and direct agents with your
Windows permissions, even while the PC is locked or SwarmTerm is in the tray.**

### Register the PC and pair one phone

1. On the PC, choose **Settings → Remote control → Enable remote control**.
   Scan the QR code with the phone you want to use. It expires three minutes
   after you enable access. Keep the code private.
2. Sign in with Rudelbruder SSO on that phone. Check the registration code
   against Settings. Choose **Register this PC** only if it matches.
3. Keep the tab open. When the phone requests access, compare both groups of
   digits with the number in Settings. On the PC choose **Approve matching
   code** only for your own request. Choose **Reject** if anything differs.
   The phone can see the workspaces after approval.
4. To reconnect, open [SwarmTerm Remote](https://swarmterm.rudelbruder.de)
   in the same phone browser profile. Choose **Connect** for the online PC
   if prompted. Only one browser can use the PC at a time.

**Register in a PC browser instead.** Use **Sign in to Rudelbruder** for the
default browser or **Copy sign-in link** for a different one. Paste the private
link into a new tab before it expires. Copying the redirected address loses
the registration details. Sign in and compare the registration code before
choosing **Register this PC**. Close the registration tab. In Settings choose
**Pair a phone**, scan the fresh QR within two minutes and sign in on the
phone with the same account. Compare the pairing code and approve on the PC.

If registration times out, enable remote control again. If the PC is already
registered and the phone pairing expired, choose **Pair a phone** for a new
code. You can also use this path after revoking an old phone.

### Install SwarmTerm on the phone

SwarmTerm Remote can sit on the Home Screen and open in a window of its own.

After an hour without activity the Remote session expires. When you return to
the installed app, it can start a fresh Rudelbruder sign-in and return to the
same view if the gateway confirms an idle timeout within the 12-hour limit.
If Rudelbruder still recognizes you, you may never see a password prompt.
With unsent drafts or unfinished work, the app leaves sign-in up to you.
Explicit sign-out never triggers this recovery.
**Settings → App** on the phone shows the steps for the browser you use. After
the first pairing a note points there once.

**Android.** The app is expected to share sign-in and pairing with the browser you
install it from, so pair first or later.

1. Open SwarmTerm Remote and go to **Settings → App**.
2. Choose **Install app**. If the button is missing, use the browser's menu. In
   Chrome choose **Install and create shortcut → Install**, or **Add to Home screen**. In
   Samsung Internet look for **Add to Home screen**. The wording depends on the version.
3. Open SwarmTerm from the Home Screen and close the browser tab. If the app says
   that the PC is in use, choose **Use here**.

Android can open links for this site in the installed app. If they go to the
browser, check **Settings → Apps → SwarmTerm → Open by default → Open supported links**.
The wording varies by phone. A browser shortcut alone cannot claim links.

**iPhone and iPad.** The app has storage of its own, so install it first and pair
inside it.

1. Open [SwarmTerm Remote](https://swarmterm.rudelbruder.de) in Safari. Tap
   **Share → Add to Home Screen**. In some layouts **Share** is in the page menu.
   Keep **Open as Web App** on and tap **Add**.
2. Open SwarmTerm from the Home Screen and sign in there.
3. On the PC show the QR code. For a PC that is not registered choose **Enable remote
   control**, otherwise **Pair a phone**. If that button is missing, a phone is still
   paired, perhaps Safari on this iPhone. Choose **Revoke phone** first.
4. Copy the link of the QR code with the iPhone camera instead of opening it. Put it
   into **Paste pairing link** in the app. The code expires after two or three
   minutes. The link holds a secret: do not send it to anyone.
5. Compare the codes and approve on the PC as described above.

- The Settings header shows **Web** for the version running on your phone
  and **Desktop** for the connected PC. They update separately. **Desktop
  unknown** means the PC did not report a valid version. **Desktop offline**
  means Remote has no current desktop connection.
- **Update ready** appears when a new version has been deployed. An installed window
  has **Settings → App → Reload app** instead of the browser's reload button. Both
  ask first if a draft or a selected file would be lost. The in-app reload returns
  to the chat, Live output or directory underneath Settings after reconnecting.
  If that conversation has changed, choose it again. Dialogs and unfinished
  actions do not reopen.
- Only one phone can be paired with a PC at a time, whether iPhone or Android.
- Before you remove the app, choose **Manage access → Unpair browser** in the list of
  PCs for each PC, then **Sign out**. On Android the key and the sign-in are
  otherwise expected to stay in the browser.

None of this has been tried on a phone yet, neither with Chrome and Samsung Internet
nor on an iPhone. Automated tests only ask Chromium whether the page can be installed
and simulate the prompt and the app window. In particular it is open whether the
iPhone camera offers to copy the link, and whether notifications show the name and
icon of SwarmTerm instead of the browser and the address.

### Change text size on the phone

In **Settings → General → Text size**, use the slider or minus and plus
buttons to choose a base size from 14 to 24. Chat and Workspaces follow
the app by default. Turn off **Follow app** for either area to set its own
size. This changes the phone view only. **Reset text sizes** preserves
timestamps, spacing and the other display choices. Existing Large and
Larger preferences carry over as chat sizes 18 and 21.

### Get notifications on the phone

On the phone open **Settings → Notifications** and turn on what you want:

- **An agent waits for an answer.** Sent once per question, about ten
  seconds after it appears, unless it was answered by then.
- **An agent asks for administrator access.** For requests an agent makes
  for a server. Older desktops do not send any.

On updated PCs and gateways, expand a group to select individual events.
Keep **Other input needed** enabled for unfamiliar CLI prompts. Your
existing waiting subscription starts with all input categories selected.

- **Usage and limits** has separate five-hour and weekly warnings, limits
  and reset notifications for Claude Code and Codex. Thresholds affect
  alerts only. A fresh reading must confirm a reset. A quiet CLI may not
  produce one immediately.
- **Pool capacity** and **Switching and recovery** follow Claude Code
  pools. An available account does not guarantee that work resumed.
- **Account health** covers sign-in issues and supported Claude Code
  billing and usage check failures. Unknown usage alone does not mean
  sign-in failed.

Account notifications are opt-in. You can exclude individual accounts.
Tapping an account alert opens the associated chat or a read-only usage
summary. Saving account names for the lock screen is optional.

The browser asks for permission when you turn on the first one. **Send test**
sends a real notification. With several PCs, choose the PC first. Each
browser has its own choice.

Tap **Agent needs input** to open the chat that raised the question. You may
have to sign in again. A closed or replaced chat cannot be reopened this way.
Updated PCs and phones show a short PC identifier by default. To see the last
known workspace and chat names, enable **Save workspace and chat names** in
Notifications. This saves names on the phone and can reveal them on the lock
screen. A chat the phone has never seen shows only the PC identifier.
An administrator alert opens the associated PC for review. A tap never
grants access. Tests and older notifications may open the main screen. Apart from
**Send test**, a visible browser suppresses its own alerts. Other
subscribed devices can still receive them. A disconnected PC cannot send
alerts before it reconnects. If you leave the page right after something came up and
have not answered it, the notification still follows.

After you answer a question or an admin request, Remote can remove its
notification from the phone. Open Remote and connect to that PC to catch up
if the app was closed. Newer questions, other PCs and test alerts stay in
place. You may still need to dismiss an alert yourself if the browser lacks
this feature, the PC has restarted or the alert came from an older version.

- **Blocked in this browser** means the browser refused permission. Allow
  notifications for the site in the browser or phone settings.
- **iPhone and iPad** need iOS 16.4 or later and
  [the installed app](#install-swarmterm-on-the-phone). It keeps its own sign-in
  and pairing, separate from Safari. Notifications work after signing in there,
  without pairing.
- Notifications continue after your sign-in ends, so that they still arrive
  hours later. They stop when you turn them off, choose **Sign out** or
  **Unpair browser** in that browser, choose **Revoke phone** on the PC (for
  all its phones), revoke the PC, or block them in the browser. **Revoke phone**
  in a desktop version without notifications does not stop them. Revoke the
  PC then.
- If a switch is off again without your doing, the browser has replaced its
  subscription. Turn it on again.

### Check PC usage and queued tasks

On the phone, open **Tasks** from Workspaces, the chat **…** menu, or the top of the pane drawer. Swipe right in chat to open the drawer. **Whole PC** shows CPU
and physical memory use across Windows. The queue totals cover builds
and tests for this Windows user across all Swarmterm workspaces. The
number of allocated logical CPUs can differ from actual CPU use.

Tasks refreshes every second while visible. A warning identifies older readings.
Open a row to inspect the task. From chat, **This session** includes verified
agent work. Choose **All sessions** to see unassigned tasks and manage the queue.
Older desktops may show only anonymous task numbers.

All six task permissions start enabled for new pairings and existing pairings
without saved choices. Saved restrictions remain in effect. On the PC, expand
**Tasks on the paired device** in Remote settings. Choose
which details the phone may read and which actions it may take. New tasks automatically capture commands and output. See the [capture limits](task-runner.md).
Review proposed changes before confirming. **Start now** can replace other
grants. A manual grant stays in effect until changed or returned to Auto.
Stopping and requeuing repeats work from the beginning and requires an
explicitly restartable task. Agent execution requests still require PC approval.

### Find a conversation

**Workspaces** opens on **Open** when the PC has live workspaces. **Saved**
lists layouts you can restore. Each tab counts workspaces. Search the selected
tab by workspace, pane or agent. Tap a workspace name to hide or show its
panes. With multiple results, the arrows beside the pane total collapse or
expand all listed workspaces. Clearing the search restores the previous view.

Each pane shows its name, agent, activity and any **Draft**. For similar
names, **Pane 2** matches the number on your PC. **Parked** means the pane
is in the PC's drawer. For parked panes, saved layouts and older PCs,
**List item 2** means the second pane in the full workspace list, even
when a search hides the first. Names come from your pane label, a useful
live title, verified CLI metadata or an early user prompt. A numbered label
appears when the PC cannot find a suitable name.

- Tap a pane to open it without changing the PC's selection. Tap its
  title or **More session actions** to open the session sheet. Switch
  between **Chat** and **Live output**, check the account and model,
  or choose **Resume session**. Tap outside the sheet to return.
- Tap **Switch panes** at the upper left or swipe right in the conversation.
  The outer edge stays available for system Back. Search by workspace,
  agent or pane name. Your draft stays with its original pane.
- Tap **+** beside an open workspace to start a session there, even when
  collapsed. **New session** below the list starts with the current
  workspace selected when available. Change it before submitting or
  choose **New workspace**. For a saved workspace, use **Restore workspace**
  and review the confirmation. **Resume on PC** resumes a single saved chat.
- Use browser **Back** and **Forward** to revisit views in this tab.
  For example, open a chat, then **Live output**. Back returns to the
  chat, and another Back returns to the workspace list. Forward retraces
  those steps. **Back** follows the previous view, while **Back to
  workspaces** opens the list directly. Back dismisses an open confirmation
  without sending the command.
- Navigation records expire when you reload. If a session was replaced,
  choose it again from the workspace list. Remote keeps recent reading
  positions in memory and checks that the original pane still exists.
- New Claude Code and Codex sessions open in **Chat**. You can send your
  first message before history appears. If you choose **Live output**,
  the arrival of history leaves that view open.
  Scroll up to load more or tap **Earlier messages**. The phone reads pages
  of up to 60 messages from the transcript. A message shows up to 20,000
  characters. An oversized record can leave a gap. Keep scrolling to see
  earlier messages. Tap **Latest** to return to new replies.
- Expand a group of tool calls to see each call with its command or
  file, results counted together and individual errors. Tap an entry to
  see what the agent ran and what came back: commands with their output,
  file edits as a diff, searches with path and pattern. Tap it again to
  close it. Open entries stay open while the chat updates. Long content
  is shortened with a note, and images appear as a placeholder. If the
  entries do not open, update the desktop and reload the web app.
  Subagent names and status come from the parent chat. **Requested**
  means the agent asked for help. The live count in Claude Code reflects
  activity the PC has observed.
- Tap **Agents** above an open Codex or Claude Code chat to browse its
  recorded agents. The count and list hide completed agents by default.
  Even at **Agents (0 active)**, open the list and turn on **Show completed**
  to read finished conversations. Search by name, role, model,
  effort or status. Details and timing depend on what the CLI records.
  The list can be incomplete for large archives or missing session files.
- Tap a **Subagent** card with an arrow to read its chat directly, even
  after completion. The card shows the child’s model and effort when
  recorded and matched to one child. If several children match, select one from the chooser.
  Cards without a matching recorded conversation have no arrow.
- **Message body unavailable (encrypted by Codex)** means the saved
  conversation includes an agent message header and an encrypted body.
  This notice says nothing about whether the agent received its task.
- Select an agent to read its conversation. Inside it, **Agents** lists its
  direct children. Use the breadcrumb to visit an ancestor, or tap **Main
  chat** to return to your draft. Back and Forward follow the views you
  visited. Child conversations are read-only. The main pane keeps running
  while you read, including delivery of previously queued messages.
- **Live output** can show terminal updates before Chat. Other agents and
  shells provide read-only output. Scroll toward the top to review earlier lines.
  At the top, pull down or tap **Earlier output** to read more of the PC's
  retained terminal buffer. Tap **Latest** to return to the changing screen.
  A full-screen app can keep its own history. In a recognized Claude dialog
  with hidden lines, use **Page up** and **Page down** to scroll the dialog.
  Rows discarded by the terminal or never drawn by the CLI are unavailable.
- Open **… → Answer** to send keys or enter text directly at a CLI prompt.
- The chat status dot is green while working, amber when input is needed,
  gray when idle, purple for saved sessions and blue for other states.
  Tap **…** for the full status.
- The Remote chat header shows the active account and percentage used over
  five hours (**5H**) or, when only weekly usage is reported, seven days
  (**7D**). **Usage —** means no current reading. Tap the title for details.
- To switch conversations in an existing idle Claude Code or Codex pane,
  clear the CLI input and open **Resume session** in the session controls.
  Search by name, preview the conversation, tap **Resume here** and confirm.
  This restarts the agent in the same pane. Choices are limited to inactive
  sessions for the same folder, agent and account.
- Under **Saved**, preview a recorded chat and choose **Resume** to open it
  in a new workspace. To reopen the whole layout, open the workspace's
  three-dot menu and choose **Restore workspace**.
- The history button beside an open workspace opens **Recent sessions**.
  Select an inactive conversation for a read-only preview. Choose **Resume
  on PC** and confirm to start a new workspace. The scan lists up to 40
  results across four profiles in the workspace folder. A note says when
  the list is not complete, for example because a session is too large or
  another program is using its file. Sessions that are already open are
  not listed. Use **Refresh** after two
  minutes or a workspace change to resume. You can keep reading older
  pages of an open preview while the PC can still verify it. Check open
  panes before retrying a resume. A pending resume notice follows you when
  you go Back. If it says the resume is unconfirmed, check open panes before
  starting another session.

### Start a session or workspace

The **New session** and **New workspace** bar stays visible as you scroll.
Tap **+** beside an open workspace or in chat to start with that workspace
selected. In chat you can switch between both actions in the dialog.

1. For **New session**, choose an open workspace with an unparked pane.
   For **New workspace**, choose the open workspace whose folder to reuse
   and optionally give the new workspace a name. Use the PC to open your
   first workspace or choose a different folder.
2. In **New session**, leave **Start fresh** selected for a blank chat.
   To continue a conversation, choose **Resume existing**. On an updated,
   signed-in PC the list starts on **All accounts** for that workspace folder,
   including accounts with no open pane. Filter by agent or account and
   search by title. More results can arrive as the PC checks older files.
   Use **Go to pane** if the conversation is already open.
   Select a conversation and check **Launch account**. The account filter
   narrows the list without changing where the conversation will open.
   If the owner is unclear, choose an account. Check the destination before
   confirming a change because another account can receive the history.
   Tap **Resume in new pane**. Other panes stay open. Use **Refresh** if
   the results expire. For a history too large to verify on the phone,
   use the desktop composer.
3. For a fresh chat, choose an available agent (Claude Code or Codex), then **Default** or
   another eligible account. For a session, **Workspace setting** inherits
   the workspace's account or pool for that agent. If neither is configured,
   the session can inherit the source pane's account when both panes use
   the same agent.
4. Tap **Start session** or **Create workspace**. If the button says
   **Choose a workspace**, tap it to select one first. The PC starts it in the
   background without taking focus. Keep the dialog open until the PC
   confirms creation and the new pane appears. The phone opens that pane.
   A new session takes half of the pane with the most space on the PC.
   Other panes stay where they are.

Closing the dialog after sending does not cancel creation. If confirmation
takes too long or the connection drops, check **Workspaces** on the PC
before retrying. Older PCs may choose the account and name automatically
and require you to open the new pane yourself.

### Check usage and switch accounts

The bar at the top of a chat always shows its account, or the pool and
account as **Pool › Account**. Tap it to
see the percentage used over five hours and seven days, local reset times
and the age of each sample. A dash means usage is unavailable. The same
figures appear when choosing a profile for a new session. Codex reads
local rollout data. Claude Code uses the PC's existing usage reports.

For a live conversation, tap another account and check the pane and
workspace before you confirm. This replaces any queued change and leaves
the pane's pool immediately. The PC waits for a safe time to copy the
conversation and restart the agent. An accepted fixed account change
can survive a phone disconnect during the first five minutes. Keep the
phone connected for longer waits and for **Switch now**. Changing logins
or revoking access can cancel the request. If the PC cannot find the transcript, the pane stays
on its current account and the picker shows the reason. Tap **Cancel switch** in the account picker to stop a
queued switch. Cancelling leaves the pane outside its former pool.

If **Queued** stays visible, tap the account to see the destination and
what the PC is waiting for. After Claude stops at a confirmed usage limit,
finished subagents can no longer hold up a manual switch. If the PC still
reports subagents or a draft, **Switch now** lets you confirm a restart
that may stop those subagents or discard unsent PC input. Check the named
account first. Active turns and unanswered prompts still have to finish.

### Use account pools from the phone

The same list shows your [account pools](#account-pools) for Claude Code chats.
Tap a pool and confirm **Use pool**. If the pane's account is in the pool,
nothing restarts. Otherwise the PC switches to one of its accounts when safe,
even if the phone disconnects. The switch needs a conversation to carry over.
In a pool you can also **Switch
now**, **Skip** the next account, **Pause rotation**, **Cancel wait** and
**Leave pool**. The bar shows what the pool is doing, for example
**Waiting for idle**.

Tap **New pool**, or the pencil beside a pool, to set its name, accounts and
their order, the percentage at which it moves on and what happens when every
account is used up. **Clear limit** removes a reported limit that no longer
applies. The first pool asks you to confirm the
terms risk. If the pool changed on the PC meanwhile, saving is refused. Open it
again to see the current version.

A new session or workspace can start in a pool too. Pick **Pool:** and its name
under **Account**. Adding or signing in to an account needs the PC.

### Read replies and preview media

Turn on **Settings → This browser → Show message timestamps** to see a
local time beside **You** and the agent's name. It starts off. Remote
uses the time recorded by the CLI when available. A newly submitted phone
message can show its local send time until the conversation updates.
Messages without a usable time show only the sender. Resetting display
preferences hides the times again.

In **Chat**, scroll wide tables sideways and tap **Copy code** on a code
block to copy it to your phone's clipboard. Code can include syntax colours.
Large or complex replies can appear as plain text. Markdown images show a
label without contacting the image host. Opening a web link visits that site.

A new session shows **No messages yet** until its first message is recorded.
**History unavailable** means that the PC could not read a conversation.

Open **… → Media** to browse the gallery, even when it is empty. For visible images and matching local
links in chat, the PC sends a small preview of at most 64 KiB. The original
downloads only when you tap it. Videos show a film icon until you open them.
An older PC sends whole images instead, so only those up to 512 KiB load on
their own. If one preview fails, tap its retry button. Tap a thumbnail or
matching link to open the viewer. The phone lists up to 12 recent items detected
from this live agent pane and registered in the PC's Media gallery. Names
longer than 96 characters, files added only by Ctrl+click, clipboard items,
annotations and private temporary files are excluded.
Older PCs may offer no media previews.

Swarmterm asks agents to save finished images intended for you under
unique, short names in the workspace, print each full Windows path on its
own line in the terminal and repeat it in the final reply. This guidance
comes through Swarmterm MCP and, for eligible Claude Code and Codex
panes, the existing SessionStart hook. Start a new pane after updating.
The client decides whether to load these instructions and the agent may
still omit a path. You can ask it to print the full path and include it in
its reply. No change to your project instructions is required.

If a reply includes an absolute Windows path to an item in this pane's
gallery, a preview appears below the answer. Tap it to open the viewer.
In live Claude Code and Codex panes, Remote also checks assistant replies
on the page you open, including earlier pages. Media files and replies can
be any age. Use a full Windows path in the workspace on its own line,
in backticks or as a Markdown link. Tool output and unrelated PC files
are excluded from this check.

- Tap **Actual size** to inspect a screenshot. Swipe or use the arrow keys
  to pan, then tap **Fit image** to see the whole image again.
- Images (PNG, JPEG, GIF, WebP) can be up to 16 MiB each. Videos (MP4, MOV,
  WebM) can be up to 64 MiB each. Playback depends on your browser's codecs.
- Use the previous and next buttons, swipe sideways or press Left or Right
  to move between files. Fit the image first and move focus off the video
  controls. **All media** returns to the gallery. Tap **Cancel** during a
  transfer. If a file changed or left the gallery, check it on the PC.

### Write a longer message

Tap the message field to open several lines above the keyboard. As you type,
paste or dictate, the field grows. Scroll inside it to review a long draft.
Tap the conversation to shrink the field without clearing the draft.
When the controls appear below the field, the down arrow (**Collapse editor**)
also closes the keyboard. Tap the field again to continue writing.
A confirmed send clears and shrinks the field. Start typing to expand it again.

### Steer a running agent

**Send** accepts up to 16,000 characters in a Claude Code or Codex pane.
In **Chat**, your message appears as soon as you send it. A clock means
the phone is waiting for the PC. One check means the PC sent the message to
the pane. Two checks mean the message appeared in the conversation. Neither
check means the agent finished the work. If delivery is unknown, check the
pane before sending again. Reloading clears the temporary indicators.

**Queued in CLI** means the CLI reported a queue. Once Remote can no longer
confirm that queue, the message shows a single check until it matches saved
history. An image-only message can stay at one check if the CLI stores it
without its original attachment path. When the CLI offers an immediate
shortcut, tap **Send queued** and confirm. This can interrupt work and submit
all queued messages, including ones entered on the PC. **Waiting for chat**
means the phone is holding a message until the CLI can accept it.

While the agent works, send a follow-up to guide it. The CLI decides when
to process it. Sending and steering take effect without a confirmation.
The square stop icon (**Interrupt agent**) asks for confirmation first.
If Codex has a pending side question but still shows its normal message
field, you can send a follow-up with files or interrupt from Chat or Live
output. The PC checks the field again before interrupting.
A message belongs to the conversation: the agent may start or finish a task
while you send it.

The PC sends a message only when it sees the agent's empty message field. It
then checks that your text arrived and that **Enter** took it. If something
is in the way, the message stays in your field and the phone says why:

- **A menu or question is open in this pane**, or another screen covers the
  message field, maybe since before you connected. Tap **Show screen** to
  read it. For recognised questions and requests use **Up** and **Down**,
  then **Enter** and **Send Enter** to choose the highlighted answer. Check
  the selection carefully before granting permissions. Use **Close with Esc**
  or **Decline** to dismiss the prompt. The phone
  asks first, because Esc can also decline a request or interrupt the agent.
- **Unsent text in the message field on the PC.** Tap **Send PC draft** or
  **Clear PC draft**. The phone asks first if the text did not come from it. Some
  numbered text looks like a list and can only be cleared.
- **Somebody is typing on the PC.** Wait a moment and send again.
- **The agent is starting.** You can go on writing and send in a moment.
- **The agent has exited.** Start a new session.
- **The PC cannot read the message field**, or your message was refused. Tap
  **Send anyway**. Wait for a current preview and check the screen before
  confirming. If it cannot refresh, cancel and check Live output. The PC
  pastes your message and presses Enter without checking the field. Text that
  is already there is sent with it. If your own text may be there already, the
  button is **Press Enter anyway** and nothing is pasted again.
  The preview stays in place during routine refreshes. If the screen changes
  and the confirmation closes, review the new screen before trying again.
  After someone edits the text on the PC, check **Send PC draft** before
  submitting. Avoid repeatedly tapping Send while a draft is visible.

**Send anyway** does not appear while a menu, question or approval is open.
Use **Close with Esc** or **Decline** first. A decision must close before a message can be sent.

### Answer a question in Chat

On a paired phone, open the live Claude Code or Codex conversation. When
Codex shows a pending question alongside normal chat, tap **Open question**.
You can keep chatting until you open it.

1. Choose a radio button or check one or more options. Changing your
   selection leaves the terminal alone. Where available, you can also
   choose **Write another answer**, add notes or type an answer.
2. Tap **Send answer**. Wait for the next question. The message editor
   keeps its draft. Use **Wait for chat** to hold a separate message.
3. When **Send all** appears, review your choices before tapping it.
   This submits the whole set to the CLI.

Custom answers must fit in the CLI field so the PC can verify the full
text before pressing Enter. If asked, shorten the answer or widen the
terminal on the PC. Your draft stays in the form while you edit it.

If the question changes on the PC, choose again. If delivery is uncertain,
check **Live output** before taking another action. Remote never
automatically resends an answer. Permissions and sign-in retain their
existing controls. Use the keyboard controls if the question is clipped,
your CLI uses a different layout, or the desktop has not been updated.
Forms require the signed-in desktop and an updated Remote web app.

When a pane **Needs input**, check the hint beside the message field.

- **Send a text answer** submits a short reply to a recognized free-text
  question. **Send a message** uses a visible empty chat prompt.
- If the PC sees a choice or permission menu, or cannot verify the text
  will fit, **Send** can leave the message **Waiting for chat** in this
  tab. **Confirm highlighted answer** submits a supported highlighted choice
  after a separate confirmation.
- For permission requests, tap **Show screen**, review the choices, and use
  **Up** or **Down** in Live output. **Enter** asks for confirmation before
  submitting. **Decline** asks before sending Esc. If only Esc is available,
  the PC could not identify the dialog. Check the PC before continuing.
- Waiting messages send in order when ordinary chat returns in the same
  pane. **Cancel** returns the text to an empty editor or keeps a separate
  copy if you are typing. Switching panes, losing the connection or a
  delivery failure stops automatic delivery. Check previous messages for
  unsent or unconfirmed copies. Copy important text before leaving the tab.

A message that starts with **!** runs as a shell command in the agent's
folder, as on the PC. Use the PC for panes without an agent.
Use **Close pane** in chat or the workspace menu to **Rename** or **Close**
a workspace. Check the target before confirming. The last pane closes its
workspace. The PC may also ask for local confirmation. Refresh the phone app
after a desktop upgrade if close or restore fails. Update the PC for the
new history, input and confirmation checks.

### Reference a project file or attach a phone file

Update the desktop and reload Remote on your phone. Open a Claude Code
or Codex pane that accepts messages and use the message field. The
paperclip (**Attachments and references**) opens the file menu.

- **Reference project file** inserts `@`. You can also type `@` followed
  by part of a name. The PC receives your search as you type. Tap a file
  or folder to insert its relative path. For example, a file with spaces
  appears as `@"Evidence/Field notes.txt"`. Suggestions come from a limited
  search of the pane's project. Hidden, ignored or sensitive-looking names
  and large build folders may be absent. The CLI interprets the reference.
- **Choose files** adds files from your phone. Select up to four nonempty
  files of at most 8 MiB each. Supported extensions are PNG, JPG, JPEG,
  WebP, PDF, TXT, MD, CSV, JSON and LOG.
- **Choose screenshot** opens the saved image picker. Files marked ready upload when you tap **Send**.
- **Paste screenshot** asks your browser for clipboard images. Allow access
  if prompted. You can also paste directly into the message field. If
  the clipboard contains both text and an image, the field pastes the
  text. Choose **Paste screenshot** to attach the image. If your browser
  cannot paste it, use **Choose screenshot**.

**Uploading** means the PC is receiving the files. If the connection drops
before submission, check the retained draft and attachments before sending
again. **Delivery unknown** means the request may already have reached
the PC. Check the conversation before you retry.

Review the attachments and tap any you want to remove. **Send** works
with or without message text. While Remote waits for the message field to
return, selected files stay on your phone. Tap **Send** when the field is
ready. Files cannot be sent with slash commands or as answers to prompts.
Sending uploads copies, including
any embedded metadata, and adds quoted temporary PC paths to the prompt.
The agent may read these files or send their contents to its provider.
The PC keeps uploads while the pane is open. Closing the pane starts a
one-hour countdown. The next cleanup removes its copies unless you reopened
the same saved pane. If SwarmTerm is offline, cleanup resumes when it runs.
Storage is limited to 2 GiB or 8,192 files. Keep the originals on your phone.

Tap an inline image, then **Draw**. One finger draws. Two fingers zoom and
pan without marking the image. Tap the percentage to fit the image, or use
the hand tool to pan with one finger. **Apply** replaces a draft attachment
and **Attach** adds a marked copy from history. Neither sends a message.

The tab keeps unsent attachments with the draft. While disconnected,
you can copy the draft text and tap **Save [filename]** for each file.
The draft also stays when a new session records its first message.
If the pane restarts, expand the previous message under **Previous draft**
or **Delivery unconfirmed** and tap **Save [filename]**. Save any files
you need before reloading, leaving the PC view or discarding the message.

An interrupted upload never resumes automatically. After reconnecting,
check **Live output** before sending again, especially if delivery is
uncertain. Recheck the pane and select the files again if needed.

### Use CLI commands from your phone

In an idle or working Claude Code or Codex pane, type `/` at the start of the
message or tap **Slash commands**. Keep typing to search. Choose a
command, add any text it needs and tap **Send**. You can also type and
send a command that is not in the list. Update the PC and reload Remote
if commands are missing or refused. Resolve any open question first.

Commands such as `/model` and `/status` can open menus during a turn.
For `/compact` during active Codex work, tap **Queue**. Remote uses Tab to
defer compaction until the turn ends. Claude Code manages its own queue.
Check Live output for the CLI’s response before trying again.

- **Claude Code** lists its own commands, your commands and skills, and
  the values for `/model` and `/effort`. The first time takes a few
  seconds. You don't have to wait for the list to send a command.
- **Codex** does not report its commands. You see suggestions for common
  ones and your skills. A skill starts with `$` and joins your message.

Remote asks first when a command leaves the conversation, exits the CLI,
signs out or can loosen permissions, for example `/clear`, `/exit`,
`/logout` or `/permissions`. Other commands are sent as typed. Check what
an unfamiliar command does before you send it.

**Use a menu.** When a command such as `/model` or `/config` opens a menu,
the phone switches to **Live output** and shows keys in place of the message
field: arrows, **Enter**, **Esc**, **Tab**, **Space** and **Backspace**. The
keyboard button types text into the menu, for a search or a letter
shortcut. Remote asks again before a choice about permissions or a
yes or no question. A menu opened on the PC shows **Open menu**.
For a recognized permission request or question, review **Live output**
and use **Up**, **Down**, then **Enter** and **Send Enter**.

**Switch model or effort.** Tap the pane title, then **Model & effort**
to see the available Claude models. Scroll down for effort
settings and CLI menus. In Codex, open the CLI menu to choose a model.
Claude Code may also save the choice as the default for new sessions.

Keep commands to one line. They never join **Waiting for chat**. If the
PC cannot verify the input field, check the desktop prompt before trying
again. A command may already be in the editor even if Enter was withheld.

### Reconnect and recover drafts

Keep SwarmTerm running. A surviving terminal host alone cannot serve the phone.
The phone notices a dead connection within about 16 seconds, or 5 seconds after
you return to the app, and reconnects by itself. Your reading position and
draft come back when the same PC and pane reconnect. A temporary blank
read keeps the last page visible while the PC retries. **The PC is not
responding** means the PC is connected but its window hangs.

Browser sign-in ends after an hour without a connected PC, and 12 hours after
sign-in at the latest. Choose **Sign in again** in the disconnected view,
finish in the new tab and return to the original tab. If blocked, use
**Open sign-in in a new tab**. The chat returns where you left it. Signing in
with a different account clears it.

**In use elsewhere** means another tab or phone is connected to this PC. Tap
**Use here** to take over. The other one then shows the same message.

If the connection keeps dropping, `diagnostics\remote-connection.log` in the
app's data folder names the reasons. It contains no messages or names.

Drafts stay in memory while switching panes on one PC. Reopen the same pane
to continue. If the pane closes or restarts, copy or discard the previous
message. Copy important drafts before reloading, leaving the PC view or
pairing again. **Not sent** means the agent did not get the message, and
you can send it again. **Send unconfirmed** means you should check Chat and Live
output before retrying. Delivery to a pane does not confirm agent completion.

### Pause, revoke or change phones

- **Sign out** on the website ends access across tabs in the same browser
  and its notifications.
  Copy drafts first. See [Remote recovery](remote-recovery.md) for a full
  device list, sign-in issues or failed credential removal.
- **Disconnect** on the PC pauses access until **Resume remote control** or
  an app restart. Pairing survives.
- **Revoke phone** on the PC removes the pairing. Use it for a lost phone,
  a new browser profile or an isolated home-screen installation. If browser
  key storage fails, enable site storage, revoke the phone and pair again
  with a fresh QR code. **Manage access → Unpair browser** on the website
  only clears that browser's key.
- **Turn off and forget credentials** removes local PC credentials. To remove
  the registration, open **Your computers → Manage access → Revoke PC**.
  Do this if credential removal fails or the PC is unavailable. Signing out
  alone leaves the pairing in place.

### Admin requests

An agent sometimes needs root on a Linux server whose sudo asks for a
password. With admin requests it asks you, and you type the password on the
paired phone or on the PC. The agent never sees it. Off by default, Standard
edition only.

Set it up once on the PC, in **Settings → Remote control → Admin requests**:

1. Install PuTTY and load your SSH key in Pageant. The server needs sudo and
   `/usr/bin/python3`.
2. Choose **Turn on admin requests**.
3. Enter a name for agents, the user, host and port, then **Read host key**.
4. Compare the fingerprint with the one the server prints itself. Only then
   choose **The keys match, add server**. Your password goes to whoever holds
   that key. If it changes later, no password is sent: remove the server and
   add it again.
5. Copy the client [`scripts/sudo-run`](../scripts/sudo-run) to
   `~/.sudo-session/sudo-run` on the server and make it executable
   (`chmod 700`). Agents send root commands through it, for example
   `~/.sudo-session/sudo-run -c 'systemctl restart nginx'`.

An agent calls `admin.request` with the server's name and a reason. The phone
and the PC show the server, its host key, the pane, the reason and how long
the session may last. The reason is the agent's own text and is not checked.
Type the password and choose **Open root session**, or **Deny**.

- A request waits five minutes and allows three attempts. After a refusal, no
  answer or three failures, all agents have to wait before the next one. If
  agents keep taking requests back, the wait grows from one to 15 minutes.
- If a request ends while you type on the PC, for example because it was
  answered on the phone, its card stays until you stop typing. Nothing you type
  there is sent, and it does not end up in a terminal.
- One request and one session at a time. Closing or restarting the pane
  cancels its request.
- While the session is open, the phone and the title bar on the PC show it with **End now**. It
  also ends after the idle time (120 minutes unless the agent asked for 5 to
  240), after 12 hours, when the pane stays closed for a minute and when you
  quit Swarmterm. Root commands that are still running are stopped. **Programs
  that a command left in the background, for example with `nohup` or `setsid`,
  keep running as root.**
- **While it is open, every program that can sign in to the server as this
  user can run commands as root**, not only the agent that asked. End it when
  the work is done.
- Root can also change the server for good. An agent could give itself lasting
  root during a session, for example with an entry in `sudoers`, and ending the
  session does not undo that. `~/.sudo-session/audit.log` on the server lists
  the commands that were run. Only grant a session to an agent you would trust
  with this.
- Passwords can have up to 250 bytes and no line breaks or control characters.
  Servers that ask for a one-time code are not supported.
- If the phone says that an answer is not confirmed, wait for the state it
  shows. Nothing is sent again by itself.
- **Saved servers unavailable** means that Swarmterm cannot read its server
  list and has left it alone. It tries again by itself. If this stays, quit
  Swarmterm, move `admin-servers.bin` out of
  `%LOCALAPPDATA%\com.apooooh.swarmterm.gn` and add the servers again.
- Not available before Windows sign-in.

### Reach the PC after a restart, before sign-in

Normally Remote works only while Swarmterm runs, so a restarted PC stays
offline until someone signs in. Enable the experimental service in **Settings → Remote control**
with **Enable before sign-in**. It is off by default. The phone
reaches it at the sign-in screen, without a password: a Windows service starts
a background worker that reopens eligible Codex and Claude Code sessions
from pinned workspaces only. Desktop session restore doesn’t add workspaces
to this list. Each session starts in its pane’s launch mode, including
Bypass or YOLO. The phone can also start
new sessions there. The bell warns if a daily check finds that this would not
work after a restart. At sign-in the app takes the sessions over. If that
fails, a dialog offers **Try again**, **Start anyway** and **Close**. Choosing
**Quit** in the tray keeps the worker off until the next restart. Standard
edition and local Windows administrator accounts only. See
[Remote before sign-in](remote-before-login.md) for set-up, limits and removal.

### Upgrade a PC you only reach remotely

Installing a new version restarts the app. The link drops until the app is
back, and the phone then reconnects with the same pairing. A failed upgrade
can lock you out, so if nobody can reach the PC any other way, use the [remote upgrade
procedure](remote-upgrade.md). It installs from a scheduled task, checks that
the link and your panes come back, waits for a message from your phone, and
restores the previous version if anything fails. Save every workspace whose
panes you want to keep first.

See the [gateway and protocol guide](../remote/README.md).

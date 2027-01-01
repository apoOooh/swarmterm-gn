# Manual smoke tests

Swarmterm GN supports Windows x64 only. Run the Windows checks here; retained
macOS/Linux notes describe upstream behavior and are outside GN support.

Run this by hand before a release, or after touching pty, focus, War Room or
worktree code. Start with `npm run tauri dev` (or `npm run tauri:dev:isolated`
when an installed Swarmterm is running — otherwise it swallows the launch).

A longer scripted War Room scenario lives in [`war-room-demo.md`](war-room-demo.md).

For account recovery use synthetic fixtures only. Replay the fixed account
cases in `pool-runtime.test.ts` with the retry and ownership fixtures.
Check the count of writes for both prompt timings, including the missing
copy case. Check that the phone shows background work before offering a
manual restart and that a changed login prevents continuation.

GN's automated browser tests are headless and mock native IPC. The following
platform checks require an intentional desktop launch and disposable test files.
Do not mark them passed from the in-memory fixture alone.

## Remote settings

- [ ] Upgrade a phone with Larger chat text. Verify Chat starts at 21 and App at 16. Enable Follow app and check the sidebar, chat and preview at both slider limits. Rotate the phone, reopen the app and check that overrides persist.
- [ ] Change text size while reading an older message, then while following the latest message. Check the visible message, draft and send controls at 200% zoom.
- [ ] Pair two browsers with different notification choices. Save, reopen Settings and confirm the choices are independent. Verify that only the subscribed browser receives a question while both are in the background.
- [ ] With test usage data, cross an enabled warning threshold twice in one window. Verify one alert, the correct account on tap and no change to pool rules. Confirm that a reset closes the warning while connected.
- [ ] Disable notification labels and verify that a locked phone shows no workspace or account names. Check that opening an admin alert requires a separate approval.

## Remote Chat questions

- [ ] In a paired Claude Code pane, keep a message draft and have the CLI
      ask a single-choice question followed by a checkbox question. Choose
      a non-default option, then two checkboxes. Verify no terminal activity
      until Send, check the review and send all. Compare the received values
      with the selections. The draft must remain unchanged.
- [ ] In Codex, open a pending side question from Chat. Check that normal
      chat works before opening it. Answer a multi-page picker and check
      that only the final step submits all answers.
- [ ] Change the selection on the PC and disconnect during delivery. No old
      choice should be delivered to a new question. Verify Live output,
      manual Answer, and the separate approval controls still work.

## Drag to split and snap layouts

- [ ] Two panes on top, one full-width below; drag a top pane's header onto the
      bottom pane → the picker appears; hover each side tile → the matching half
      is shaded; drop on **left** → the other top pane widens, the bottom slot
      is split side by side with the dragged pane on the left. Shells keep
      running (a `ping -t localhost` keeps counting).
- [ ] Drop on the picker's **Swap** centre → the two panes swap, layout shape
      unchanged.
- [ ] Two side-by-side panes: drag one → the snap bar shows **Side by side** and
      **Stacked**; drop on the bottom slot of **Stacked** → stacked, dragged pane
      at the bottom. With 3+ panes the bar also offers grid, main-left and
      main-top, and hovering a slot outlines the resulting layout.
- [ ] Maximize a pane with 3+ panes: header has a violet bottom border, violet
      restore button shows `+N` (floating panes counted, drawered ones not);
      sidebar marks the maximized row, dims the others with a crossed-out eye
      while their state dots stay bright, and the heading shows *Maximized*.
      Clicking a dimmed row ends the zoom and clears all markers.
- [ ] Snap/dock a zoomed pane (zoom ends), with a pane in the drawer (it stays
      parked and restores at the end), and drop a pane on a War Room tab while
      the bar is showing (still joins the room).

## Tidy layout

- [ ] Split a pane right, then split the new pane right again, so three panes
      sit in a row with the first at half width. Sidebar **⋮ → Tidy layout** →
      all three become equal thirds right away (the separators move, no
      shell restarts).
- [ ] In a 2×2 grid drag the separators to odd positions, then Tidy layout →
      rows and columns are even again. Entry is greyed out in a one-pane
      workspace.
- [ ] Tidy a workspace you are not looking at, then switch to it → already
      even. With a pane in the drawer or floating, Tidy sizes only the panes
      on screen; after restoring the pane, Tidy layout again evens out all.
- [ ] Zoom a pane, then Tidy layout → the zoom ends and the even layout shows.

## Corner resize and floating panes

- [ ] In a 2×2 grid, hover where the separators meet → a handle lights up;
      dragging it resizes width and height together.
- [ ] Float pane (header button) → the pane floats above the layout, its
      shell keeps running; the grip bar moves it, edges and bottom corners
      resize it.
- [ ] Drag the floating pane's header onto another pane's dock tile → it
      docks on that side. Float again, press the button → it returns to its
      original slot.
- [ ] Maximize another pane while one floats → the float hides; restore
      brings it back.

## Pane header overflow

- [ ] Split a Claude pane right three or four times until the panes are narrow:
      agent icon + mode, title (truncated), folder name, maximize and ✕ stay
      fully on screen in every header; a `⋯` button appears.
- [ ] Hover a narrow header: after a short pause a second row drops over the
      terminal with the hidden controls; moving the mouse into it keeps it open,
      leaving closes it. Widen the pane: `⋯` and the row disappear.
- [ ] From the dropped row open the shell menu and pick a shell, then split
      right: both work, the row stays up while the menu is open.
- [ ] Click `⋯`: the row stays open after the mouse leaves; clicking `⋯` again
      or elsewhere closes it. Typing in the terminal afterwards still works, and
      `Esc` in the terminal (e.g. vim) leaves the pinned row open.
- [ ] Dragging a narrow pane by its header still swaps/docks it; double-clicking
      bare header space still maximizes.
- [ ] Pane identity: hover a header, click the smiley left of the title, set
      name "Reviewer", the bug icon and a color, Enter. Header shows icon +
      **Reviewer** · agent title; the sidebar row shows the icon; the pane is
      not restarted. Right-click → Set identity… opens the same dialog; an emoji
      works, text in the emoji field is refused; Clear identity restores the
      plain title. Restart the app: the identity is kept.
- [ ] Identity dialog: pick a color and tick *Tint the top bar* — the preview
      and then the header bar take the color (bottom border full color); the
      checkbox is disabled with No color. Search icons for "arrow up": matches
      appear, Enter picks the first without saving the dialog; the chosen
      icon shows in the header, sidebar and after a restart. Scroll the grid
      to the end: icons appear as you scroll. Maximize the pane: the zoom
      border stays violet. Light and dark theme: header text stays readable.
      Clicking the bold identity name also opens the dialog.
- [ ] Composer: type a Name, create — the tab uses it (with its case); leave it
      blank — the tab is named after the folder.
- [ ] Open a file in the focused pane's editor, then rename a workspace (tab
      double-click and sidebar ⋯ → Rename): click into the field, Home/End,
      type "Alpha" and "alphA" — capitals at both ends stick, focus stays in the
      field until Enter.
- [ ] Settings → Title bar: mark Split right as Core — it stays in a narrow
      header; drag Shell to the bottom — it moves to the end of every header and
      is first to collapse. Restart the app: the layout is kept. Reset to
      defaults restores the original header.
- [ ] Settings → Title bar: set Float pane to "⋯ only" — even a wide header
      shows `⋯` and Float sits only in the hover row; set Handoff brief to
      "Off" — it is gone from the header and the hover row.

## Pane drawer

- [ ] In a 3-pane workspace run `ping -t localhost` in one pane, click its
      archive button: it vanishes, the others fill the gap, it is listed under
      Drawer in the sidebar and the workspace row shows the archive count.
- [ ] Wait, click the drawer row: the pane returns to the same slot and size,
      the ping kept counting, scrollback is intact, keyboard focus is in it.
- [ ] `Ctrl+Shift+D` parks the focused pane; bare `Ctrl+D` still reaches the
      shell. Park every pane: the workspace shows the empty drawer message.
- [ ] Park a zoomed pane, a broadcast member and a pane with an open web
      preview; restore each. Park a Claude pane mid-task: its state dot still
      updates in the drawer row and `Ctrl+Shift+J` restores it when it needs you.

## Default launch mode

- [ ] Fresh profile: a new Claude Code pane starts in normal mode (header shows
      "Default"; Claude asks before an edit).
- [ ] Settings → Terminal → Default launch mode → Claude Code = Bypass permissions:
      a confirmation explains the risk; Cancel (or Esc) keeps the old default.
      Confirm: a new Claude pane starts bypassed; an already running pane is not
      restarted and keeps its mode. Restart the app: the choice is kept.
- [ ] Pane header agent menu → Bypass permissions (Codex: YOLO): the confirmation
      appears and owns the keyboard (typing does not reach the pane); Cancel keeps
      the mode, confirm restarts in it.
- [ ] From Settings → Default launch mode, pick Bypass → the confirmation opens;
      Esc closes only it (Settings stays open) and focus returns to the button. The header shows a red `BYPASS` / `YOLO`
      badge; switching back to a safe mode removes it and asks nothing.
- [ ] Worktree mode on, a bypassed Claude pane calls `worktree.spawn` → the
      worker pane starts in Default (or the Settings default if that is safe),
      with no red badge.
- [ ] Pane header → Plan on a Claude pane: Claude restarts in plan mode and
      continues the conversation.
- [ ] Codex default = Safe: a new Codex pane runs `-s read-only -a on-request`.

## Default AI provider for splits

- [ ] Fresh profile: split right/down opens a plain shell; tooltip just "Split right".
- [ ] Settings → Terminal → Default AI provider = Codex: split opens Codex, the
      tooltip says "Split right (Codex)". Restart the app: the choice is kept.
- [ ] Alt+click a split button: a plain shell opens.
- [ ] Workspace ⋮ → Split opens… → Claude Code: splits there open Claude while
      another workspace still opens Codex. "Settings default" reverts it.
- [ ] Composer "Split opens" = Claude Code: the new workspace's ⋮ menu shows it ticked.
- [ ] Uninstall an agent's CLI (rename it off PATH, re-probe): it disappears
      from the composer's "Split opens" list unless it is the current choice,
      shown as "(not installed)"; a stale default falls back to a plain shell
      on split. A workspace default or template that assigns it creates plain
      terminals for those slots.
- [ ] Worktree isolation on: a default-agent split starts in the workspace
      folder, no new `swarm/*` branch appears.

## Astera themes and Files (GN)

- [ ] Select each of Vega, Orion, Umbra, Aurora, Antares, Quasar and Sirius;
      check palette contrast, font loading, menus, dialogs and preview cards.
      While a shell emits output, switch themes and verify PID/scrollback survive.
- [ ] Click terminals with different folders/worktrees; Files follows configured
      roots. Run `cd` in one shell; its explorer root stays fixed. Switch back
      and check expanded folders. Try a symlinked project root.
- [ ] Resize all three sidebar sections, sidebar width and terminal/editor split.
      Use separators with the keyboard and check the editor fills its whole pane.
- [ ] Browse a directory with thousands of entries; scroll, filter loaded files,
      range-select and navigate with arrows/typeahead without terminal input.
- [ ] Create, rename, duplicate, cut/paste and drag files across roots. Confirm
      existing destination files survive, errors stay visible and undo works.
- [ ] Windows Explorer: copy files into the
      OS clipboard, import through the context menu, then copy back out. Test
      long paths, spaces and Unicode. Verify explicit clipboard-unavailable errors.
- [ ] Delete nested folders and restore history after restarting the app. Test
      a destination-name collision, a symlink and a >50 MiB snapshot skip warning.
- [ ] Open a UTF-8 BOM/CRLF file in two panes, edit/save and verify original
      encoding/newlines, shared buffers and undo after switching tabs. Modify it
      from another program; clean buffers reload, dirty buffers require a choice.
- [ ] Cancel closing a dirty tab, pane, workspace and tray Quit. Save/Discard
      succeeds; closing the window to the tray keeps buffers and shells alive.
- [ ] Change files and git status from another process, including an isolated
      worktree and a renamed/recreated directory; Files and open tabs update.
- [ ] Render Markdown with GFM, source links, local/remote images, duplicate
      headings, fenced code and preview search. Check synchronized split scrolling;
      script tags and javascript URLs cannot execute.
- [ ] Open an SVG: split preview updates while typing, wheel zoom keeps the
      cursor point, drag pans, Fit/100 %/backgrounds work; an inline `<script>`
      in the SVG does not run.
- [ ] Open an HTML page with a relative stylesheet, image and inline script:
      all load, unsaved edits show after ~300 ms, Save keeps the view.
      `window.parent`/`__TAURI__` access fails; a `../` link out of the project
      root is refused. **Browser** opens the system default app.
- [ ] Preview each image/video format supported by the native webview. Seek a
      video, regenerate it, verify stable-change reload and playback position;
      switch workspaces and check background playback stops. Test missing files.
- [ ] Run Python/pytest/Node/Compose/.NET files; only a new plain-shell pane runs
      the command. Original agent panes remain running. Ctrl+click a terminal
      path opens the integrated editor at its line/column.
- [ ] With the native web preview visible, open file menus and dirty dialogs;
      preview hides beneath overlays and restores after dismissal.

## Basics

- [ ] Launch → one workspace, one terminal; run a command and see output.
- [ ] Split a pane horizontally and vertically; drag the separator; close a
      pane → the tree collapses.
- [ ] Drag a pane header onto another pane → the two swap, shells stay alive.
- [ ] Add / switch / rename / close / drag-reorder workspaces in the navbar.
- [ ] Composer: native folder picker returns the right path, recent folders
      work, agent steppers allocate correctly, the layout preview matches the
      result, `⌘/Ctrl + Enter` creates the workspace.
- [ ] Navbar terminal list: clicking an entry focuses that pane.
- [ ] Close the window → hides to tray (ptys stay alive); tray → Show restores;
      tray → Quit exits and kills every pty.
- [ ] The tray/menu-bar icon shows the box-logo mark (macOS: monochrome
      template that flips with the menu-bar theme; Windows/Linux: the color
      compact tile).
- [ ] Launch a second instance → only focuses the existing window.
- [ ] Custom titlebar renders; dragging it moves the window; edges resize
      (Windows/Linux — macOS uses native traffic lights).
- [ ] Minimize / maximize-restore toggle the right icon state (Windows/Linux).
- [ ] The close button hides to tray without quitting (Windows/Linux).

## Terminal

- [ ] **Truecolor:** run a 24-bit colour CLI → colours are exact, not
      downscaled to 256.
- [ ] **UTF-8:** print emoji, box drawing and accented text in a stream → no
      mojibake.
- [ ] **IME:** type Vietnamese with Telex (or a CJK IME) → no lost or duplicated
      characters; backspace deletes exactly one character, including NFD
      compositions.
- [ ] **Copy/paste:** with a selection `Ctrl/⌘+C` copies; with no selection
      `Ctrl+C` still sends SIGINT; `Ctrl/⌘+V` pastes exactly once.
- [ ] **Screenshot paste:** `Win+Shift+S`, then `Ctrl+V` in a Claude Code and a Codex
      pane → a `%TEMP%\swarmterm-paste\paste-*.png` path is inserted once and the
      agent attaches it as an image. Same in a plain shell → nothing happens.
- [ ] **File drop:** drop a file on a pane → the path is inserted, quoted for
      that pane's shell.
- [ ] **Shell switch:** pick another shell in the pane header → that pane
      respawns with it, other panes are untouched.
- [ ] **Keyboard focus:** click the titlebar / a tab / a pane header, then type
      immediately → characters reach the terminal; Tab triggers shell
      completion instead of walking the focus ring.
- [ ] **Activity dot:** lights while a pane streams output, clears when quiet.
- [ ] **Environment filter:** quit Swarmterm, start it from a `cmd` with
      `set FOO_API_KEY=x` → in a new cmd pane `echo %FOO_API_KEY%` prints
      `%FOO_API_KEY%` (not set). Add `FOO_API_KEY` to **Settings → Terminal →
      Environment → Always pass these variables**, open a new pane → prints
      `x`. A command routine `echo %FOO_API_KEY%` behaves the same.

## Terminal links

- [ ] URL: `echo https://example.com` → hover underlines it; a **plain click**
      opens the OS browser and does NOT open the in-app preview column.
- [ ] Drag-select that URL with the mouse → text selects, no browser opens.
- [ ] Absolute path: `ls $PWD/package.json` → plain click does nothing;
      `⌘/Ctrl + click` opens it in the editor.
- [ ] Network paths: a file on a mapped drive and one under `\\wsl$\<distro>`
      (also below a symlinked folder there) are links. In a pane started on a
      share its files are links; the same path in a pane started on `C:` is not.
- [ ] Relative path with line: `echo "src/lib/terminal-links.ts:15:1"` →
      `⌘/Ctrl + click` opens line 15. Then `cd src`, `echo
      "lib/terminal-links.ts:15"` → still resolves (bash/zsh; not PowerShell —
      see Known limits in the README).
- [ ] Non-existent path: `echo "src/lib/does-not-exist.ts:9"` → no underline,
      click does nothing.
- [ ] OSC 8 from an agent: run `claude` in a pane and have it read a file so it
      prints a path → `⌘/Ctrl + click` opens the right file.

## Broadcast and settings

- [ ] `⌘/Ctrl + Shift + B` enters broadcast; `Alt + Click` adds/removes panes;
      typing once reaches every group member; `Esc` exits.
- [ ] Settings → Terminal: changing font / size / line height / ligatures
      updates the preview and every pane.
- [ ] Ctrl + mouse wheel over a pane: *Pane under the mouse* resizes only that
      pane (shell and Claude Code reflow, plain wheel still scrolls, Claude Code
      fullscreen does not scroll), `Ctrl + 0` resets it; *All panes* moves every
      pane and the Size stepper; *Off* leaves Ctrl + wheel alone. The app UI
      itself never page-zooms.
- [ ] Settings → Keyboard Shortcuts lists the bindings for the current platform.
- [ ] `⌘/Ctrl + B` toggles the sidebar; `Esc` closes Settings.
- [ ] Sidebar hidden: resting the mouse on the left window edge slides it in over
      the terminals (no terminal resizes); moving away slides it out. Items and
      menus in it work, and it stays open while one of its menus is up. An open
      preview column never paints over it. Dragging a workspace out of the rail
      doesn't close it mid-drag.
- [ ] Settings → Appearance → *Peek sidebar on left edge* off: the edge does
      nothing; the choice survives a restart.
- [ ] Right panel closed: resting the mouse on the right window edge slides it in
      over the terminals (no terminal resizes); moving away slides it out. Git
      and War Room work in it; a pane dragged onto it joins the War Room without
      it closing mid-drag. Preview shows "Pin the panel"; the pin button docks
      the panel. *Peek right panel on right edge* off: the edge does nothing.
- [ ] Composer: *Save as default* → reopen the composer, the folder, counts,
      agents, worktree toggle and *Split opens* come back. *Save as template…*
      with a name → the *Template* picker lists it and applies it.
- [ ] Settings → Workspaces: editing the defaults changes the next composer;
      add / edit / duplicate / delete a template; *Reset to built-in* restores
      2 terminals with 1 Claude Code. Everything survives a restart.
- [ ] Restart the app → appearance and terminal preferences are remembered.

## Worktrees

- [ ] The "Isolate features in git worktrees" toggle is disabled for a
      non-repository folder (and for a repo with no commits yet).
- [ ] Toggle on + create a workspace with 3 Claude panes → 3 worktree
      directories exist next to the repo, 🌿 badges appear immediately without
      typing a prompt.
- [ ] Broadcast one prompt to the 3 panes → 3 separate, clean diffs on 3
      branches in the Git tab.
- [ ] `worktree.remove` refuses a worktree with uncommitted changes; commit and
      retry → the directory is removed.
- [ ] Create a workspace with the toggle OFF, call `worktree.spawn` → fails with
      "worktree isolation is not enabled".
- [ ] Closing a pane or workspace does NOT delete any worktree.

## Media panel

- [ ] The Swarmterm MCP server lists no `media.*` tool, and its instructions do
      not mention the Media panel.
- [ ] Run `echo C:\path with spaces\shot.png` (existing file) in a pane:
      a "1 new image/video" pill appears, the strip shows `shot.png` with its
      thumbnail, the Media panel does not open, typing continues in the shell.
- [ ] A large image (wider than the panel) shown in the Media tab is centred
      and scaled to fit the viewer, never shifted off to the right.
- [ ] Click the pill: the Media tab opens on that image and shows it, the pill
      is gone and keystrokes still land in the terminal.
- [ ] Click a second strip item: it loads and shows. An MP4 plays
      and seeking works (range requests).
- [ ] Ctrl+click a media path outside the project in the terminal: the Media
      tab opens on it. Ctrl+click a `.txt` path still opens the editor/file
      manager as before.
- [ ] Print the same path again: no new pill. Print a relative `out/x.webp`
      and a quoted `"a b.gif"`: both are picked up; a missing, `.svg` or
      `\\host\share` path is not.
- [ ] Switching from Preview to Media hides the native preview webview.
- [ ] `cat` a large log (no media paths): no visible slowdown versus before.

## Media zoom

- [ ] Wheel over an opened image in the Media tab: it zooms in/out around the
      pointer (the spot under it stays put), stopping at 10% and 2000%; the
      corner shows the percentage. A touchpad pinch zooms too.
- [ ] Wheel over the thumbnail strip, or over the viewer outside the image:
      the strip scrolls / nothing zooms. A video does not zoom.
- [ ] Zoomed in: left-drag pans, the image cannot be dragged out of the panel;
      double-click or **Fit** returns to fit, **1:1** shows real pixels.
- [ ] Keystrokes still reach the focused terminal after zooming, panning and
      clicking Fit/1:1.
- [ ] While annotating: zoom in, draw a pen stroke and a rectangle; they land
      under the pointer. Middle-drag and Space+drag pan without drawing; Space
      with the pointer elsewhere types a space in the terminal. Marks stay sharp
      after zooming; Save copy is identical to an unzoomed save.

## Media annotate

- [ ] An opened image shows **Annotate** in the viewer title; an unopened item
      and a video do not.
- [ ] Draw with pen and marker, a line, an arrow, a rectangle and an ellipse
      (drag up-left as well as down-right), with Fill on and off and different
      colours/widths: the live preview follows the pointer and each shape lands
      where it was drawn. Resize the right panel: the marks stay in place.
- [ ] Undo removes marks newest first; Clear then Undo brings them all back.
- [ ] While drawing, and right after moving the width slider or toggling
      Fill, keystrokes still go to the focused terminal (arrow keys do not
      move the slider).
- [ ] Re-print or overwrite the image file while annotating: the marks still
      sit on the picture you are drawing on, and the saved copy shows it.
- [ ] While annotating, Esc with the
      pointer over the image leaves annotate mode; Esc elsewhere reaches the agent.
- [ ] Save copy: a `<name> (marked).png` item tagged `marked` is selected, shows
      the marks at full resolution, and the original file is unchanged on disk.
- [ ] Drag the marked item (or the toolbar grip while annotating) into a Claude
      Code pane: the agent attaches the image and sees the marks.
- [ ] A very large image (e.g. 10000 px wide) saves downscaled to 8192 px
      without freezing the UI.
- [ ] Quit Swarmterm: `%TEMP%\swarmterm-marked\<pid>` is gone. The MCP server
      lists no tool for annotating or reading marked images.

## Media popup and clipboard images

- [ ] Defaults: with a fresh profile, Settings → Media shows the popup and
      Clipboard images off; a printed media path and copying a screenshot show no popup.
- [ ] Turn on Show popup, `echo` an existing image path while you type in a
      pane: the corner popup lists the item, keystrokes keep landing in the
      shell, and it hides after ~6 s.
- [ ] Hover the popup for 15 s: it stays; leave: it hides a full timeout later.
      Scroll a long list: the countdown restarts.
- [ ] Press Esc while hovering: the popup closes and the agent does NOT receive
      the Esc. Esc with the pointer elsewhere goes to the terminal.
- [ ] Click an item: the Media tab opens on it, the popup closes, typing still
      goes to the terminal and the image loads. Image rows show thumbnails;
      a video row shows the film icon.
- [ ] With the web preview open, trigger the popup: the preview hides while the
      popup is up and comes back after it hides.
- [ ] Turn on Clipboard images, press Win+Shift+S and snip: a `clipboard` item
      appears in the Media tab and the popup. Copy the same image again: no new
      item. Copy a PNG and an MP4 file in Explorer: both appear as the files.
- [ ] Copy text: nothing happens. Turn Clipboard images off and snip: nothing.
- [ ] Copy a large (4K) screenshot: the UI does not stutter.
- [ ] Quit from the tray: `%TEMP%\swarmterm-clipboard\<pid>` is gone.

## Media drag into panes

- [ ] Drag an opened image from the Media strip: after a few pixels a ghost
      with its thumbnail follows the pointer (film icon for an opened
      video, image icon for any unopened item) and the pane under it gets the drop ring.
- [ ] Release over a Claude Code pane: the path arrives as a paste and the
      CLI shows `[Image #1]` (Codex likewise); the pane has the keyboard.
- [ ] Release over a PowerShell pane: the quoted path is typed, nothing runs.
- [ ] Drag an unopened item into a pane: its path is typed, the strip still
      shows the placeholder and its media URL still answers 404.
- [ ] Release over the web-preview column, the navbar or the panel, or press
      Esc mid-drag: nothing is typed. A plain click still opens the item.
- [ ] With the popup up, drag one of its rows into a pane: same result.

## Web preview

- [ ] Preview a framing-hostile site: type `github.com` in the address bar —
      the page must render (not a blank frame).
- [ ] Click links inside the page: the address bar URL and tab title follow;
      Back returns and Forward re-advances.
- [ ] Popup handling: on a page that calls `window.open` (e.g. an OAuth
      "sign in" link), the preview navigates in place — no OS window appears;
      Back returns to the opener page.
- [ ] Overlay z-order: with a preview showing, open the workspace-tab context
      menu and the Settings dialog — both must render ABOVE the page (the
      preview hides while they're open, showing the dimmed placeholder).
- [ ] Focus: have an agent call `browser.open_preview` while you type in a
      terminal — keystrokes keep landing in the shell.
- [ ] Resize: drag the panel separator — the page stays glued to the column
      with no white gaps or smearing.
- [ ] Pane switch keeps page state: two panes with previews — switching
      between them must not reload either page.
- [ ] Kill a pane with an open preview: the webview disappears with it; other
      panes' previews are untouched.
- [ ] Welcome z-order: with a preview showing, open Welcome ("+") — the page
      must hide (no native paint over the Welcome page); closing Welcome
      brings the preview back.
- [ ] Switch agent/shell on a pane with an open preview (composer respawn) →
      the address bar clears to its empty state; opening a new URL works and
      shows.
- [ ] Type `exit` in a pane with an open preview, then respawn/restart it →
      same: address bar clears, a new URL opens and shows.
- [ ] With a preview open: drop a file from Explorer on a pane, open a file in
      the Files panel, open Tasks, close the window to the tray and Show it,
      then Quit. All of it works.

## War Room — basics

- [ ] Drag two agent panes into the War Room tab → member chips appear and an
      intro is typed into each pane.
- [ ] **Probe:** agent A sends a probe → the transcript shows it, idle agent B
      is nudged and reads its inbox.
- [ ] **Execute off (default):** agent A sends execute → refused with a message
      telling it to use probe; nothing reaches pane B. The Moderator's own
      Execute from the composer still runs in pane B.
- [ ] **Execute:** Settings → Terminal → Agent safety → allow agents to run
      prompts in other panes; agent A sends execute → the prompt runs in pane B
      and the transcript marks it orange. Turn it off again → the next execute
      is refused without restarting anything.
- [ ] **Pane tag:** two members with the same title show different `Pane N`
      tags in the member list, message headers and the target list; swap the
      panes' order → the tags follow; with a second workspace open the tag
      adds the workspace name; `list_peers` returns the same text as `pane`.
- [ ] **Revocation:** drag a chip out or press ✕ → the next tool call from that
      pane is refused with "not in the War Room".
- [ ] **PTY death:** close a member pane → the transcript logs the leave and
      `list_peers` shows no ghost.

## War Room — moderator and typing guard

- [ ] Broadcast a probe from the composer → both panes are nudged; the
      transcript shows one `Moderator → everyone` group with a crown avatar.
- [ ] Direct probe to one member → only that pane is nudged.
- [ ] Switch to Execute → the `Everyone` row disappears, the input turns orange;
      sending a short prompt pastes and runs it in that pane only.
- [ ] An agent sends to `__moderator__` → the reply lands in Discussion and
      nothing is typed into any pane.
- [ ] An agent sends `mode: "execute"` to `__moderator__` → rejected.
- [ ] Type half a line into pane A without Enter, then probe pane A from the
      composer → nothing is typed, the half line is intact, the pill appears in
      pane A, and the Members sub-tab shows `⏸1`.
- [ ] Press Enter in pane A → the nudge arrives right after.
- [ ] Repeat, then click the pill instead → delivered immediately.
- [ ] Repeat, then click into pane B → pane A's pill stays. An unsubmitted line
      holds regardless of focus.
- [ ] Close pane A while a delivery is held → no stray text, no orphan badge.

## War Room — multiple rooms

- [ ] Launch → one "War Room" tab; drag a pane into the panel body → it joins
      that room and the intro names it.
- [ ] `+` creates "Website B"; drag a second pane straight onto the B tab → it
      joins B and the first room is untouched.
- [ ] `war_room.list_peers` from each pane shows only same-room peers, with the
      correct `room` name.
- [ ] Broadcast in room A → room B's transcript receives nothing.
- [ ] Drag a member chip from A onto tab B → A logs Leave, B logs Join
      (pending), the intro is retyped, and the next tool call reconnects.
- [ ] Double-click a tab → rename inline; composer and transcript update at once.
- [ ] Press ✕ on a room with members → two-step confirm → members disconnect,
      the tab disappears, the active room falls back to a remaining one.
- [ ] With only one room left → its tab has no ✕.
- [ ] While viewing room A, queue a message into a pane being typed in in room B
      → tab B shows `⏸N`.

## Claude Code status line

- [ ] Open a workspace with a Claude Code agent pane. Within a few seconds of
      the first prompt the line under the input box reads
      `mcp ✓  ·  ctx <n>k/<n>k <n>%`.
- [ ] A fresh Claude session reads `ctx —` until its first reply.
- [ ] In a plain Terminal pane run `claude --strict-mcp-config` → `mcp …`:
      Claude is alive but never called our server.
- [ ] With a Claude pane running, quit Swarmterm from the tray (Quit, not
      close-to-tray) → the next render reads `mcp ✗`.
- [ ] Run `claude` in a system terminal → the `mcp` segment is absent, only
      `ctx …` renders.
- [ ] Let a session pass 70% context → the `ctx` segment turns amber; past 90%
      → red.
- [ ] Settings → Terminal → Agent status line → off. `statusLine` is gone from
      `~/.claude/settings.json` and every other key survived. Toggle back on →
      it returns, pointing at the current binary.
- [ ] Put your own `statusLine` in `~/.claude/settings.json`, relaunch
      Swarmterm → it is untouched (a warning is logged to the devtools console).
- [ ] Switch a pane's agent (respawns the pty under the same id) → the line
      drops to `mcp …` until the new Claude connects.

## Saved workspaces

Automated checks: `npm run test:e2e -- tests/e2e/saved-workspaces.spec.ts`
uses IPC mocks. With an already running Dev app on CDP port 9333,
`node scripts/check-saved-workspaces-native.mjs <existing folder>` exercises
real terminal creation and restore. `python scripts/check-session-hooks.py
src-tauri/target/release/swarmterm.exe` checks built hook CLIs with a loopback
server. The full Quit/restart and conversation checks below require real CLIs.

- [ ] Upgrade a profile with saved cards but no session record. Only existing
      pins open. In Settings → Workspaces, **Restore previous session on
      startup** is checked by default.
- [ ] Leave two unpinned workspaces open, reorder them and focus a secondary
      pane. Close a third unpinned workspace and one pinned workspace. Quit
      from the tray and relaunch. Pins open once in the configured order,
      then the two open workspaces in sidebar order. Check keyboard focus.
- [ ] Disable session restore and restart. Only pins open. Unpin everything,
      restart and check that Welcome appears. Re-enable restore, open one
      workspace, close it and restart. Welcome still appears.
- [ ] Create four panes (two Claude Code, two Codex) in the same working folder.
      Review/trust Swarmterm's Codex hooks through `/hooks`, send a distinct
      message in every pane, and verify the Saved card reports four sessions.
      Capture must leave every existing terminal running without a respawn.
- [ ] Resize both split directions, rename the workspace, change a Codex launch
      mode and use a worktree in one pane. Quit from the tray and restart
      with session restore enabled. Verify that split sizes, agents, shells, folders, launch mode,
      worktree badge and each distinct conversation are restored.
- [ ] Open the same card while its workspace is live: focus the existing one,
      with no duplicate workspace or terminal. Rename and cancel with Escape.
- [ ] Forget an open workspace: terminals stay alive, the card disappears,
      and later layout changes, closing and restarting do not recreate it.
- [ ] Close a workspace immediately after creating/resizing it (before 500 ms),
      then reopen: the final snapshot is retained. Close one pane: the saved
      tree contains the remaining panes.
- [ ] Remove a saved pane/worktree folder or agent session, then reopen:
      show a notice and start fresh; missing pane folders use the root folder.
      Temporarily move the root folder: reopening stops with a notice.
- [ ] Use an old Codex CLI or disable hooks: no unsupported flags are added;
      layout restore works and new session capture remains unavailable.
- [ ] Keep foreign Claude/Codex hooks (including inline TOML and comments).
      App restarts retain them, repair only Swarmterm's command after a move,
      perform no steady-state config writes, and never change hook trust.
- [ ] Check saved storage for terminal text, prompts, startup commands, file
      tabs, unsaved buffers and broadcast groups. None should be present.
      Only hosted layouts need terminal IDs for reattachment.
- [ ] Codex turn edges (SWA-71, Codex 0.163+): after the update Codex asks
      to review Swarmterm's new Stop/Interrupt hooks in `/hooks`; trust them.
      With Speak announcements and Allow excerpts on, a Codex turn in a
      background pane is announced once with the agent's `<voice>` line,
      Esc in a running turn is said as interrupted and lands in the bell, and
      no "fertig" is said while the turn is still running. With the new hooks
      untrusted, the pane's status and announcements behave as before.

## Session resume (composer)

- [ ] Pick a folder with prior Claude Code activity → "Resume sessions"
      (below Recent) lists them newest first, with agent icon, relative
      time, and All/Claude Code/Codex/OpenCode/Qwen Code tabs (0-count tabs
      disabled).
- [ ] More than 6 sessions → "Show all (N)" opens the two-column sessions
      dialog (agent rail + search); ticks made there survive Done/Esc and
      tab switches.
- [ ] More than 5 recent folders → Recent shows 5 + "Show all (N)"; it opens
      the Recent-folders dialog — search filters, clicking a row fills
      Working folder and closes, ✕ removes, Esc/backdrop/Done dismiss.
- [ ] Narrow window → session tabs wrap to a second line; rows truncate.
- [ ] Tick one + Create → the new pane runs `claude … --resume <id>` and the
      old conversation is visible.
- [ ] Folder with no sessions → no "Resume sessions" section, composer
      otherwise unchanged.
- [ ] Uninstall/rename an agent CLI → its sessions disappear from the list.
- [ ] Worktree toggle ON + a ticked session → stepper panes get worktrees,
      the resume pane spawns at the session's original folder.
- [ ] Switch agent on a resume pane via the header dropdown → pane respawns
      fresh (no --resume in the typed command).

## Agent roster (per agent, requires that CLI installed)

Run this block once per newly supported agent — GitHub Copilot, Qwen Code,
Amp, Gemini CLI, Cursor Agent, Antigravity, OMP — on a machine that has it:

- [ ] Composer shows the agent with its icon; stepper assigns panes; the
      agent list scrolls past ~9 rows without clipping the dialog.
- [ ] Uninstalled CLI → the composer does not list it at all.
- [ ] Spawn a pane → the CLI starts; state dot turns yellow while it works,
      red on a permission prompt, green when finished in background (OMP:
      plain activity dot only — expected).
- [ ] Per-pane agent switcher lists the agent and respawns onto it.
- [ ] War Room: drag the pane into a room → probe lands in inbox; execute
      pastes + runs the prompt (Copilot: verify the pasted Enter is not
      swallowed after focus loss — herdr reports it needs a focus-gained
      event first; if it reproduces, file it).
- [ ] Qwen only: "Resume sessions" lists prior qwen sessions for the folder
      and Create runs `qwen --resume <id>`.
- [ ] Qwen only (MCP): a qwen pane sees the `swarmterm` MCP server
      (`/mcp` or `qwen mcp list`) and can call `browser.open_preview`.
- [ ] Worktree toggle ON → `worktree.spawn` accepts the agent's template id.

## Signed release (macOS)

Run against the `.dmg` produced by `npm run release:mac`, ideally on a Mac that
has never run Swarmterm from source. Details in
[`release-macos.md`](release-macos.md).

- [ ] The disk image opens with no Gatekeeper warning after
      `xattr -w com.apple.quarantine "0083;00000000;Safari;" <dmg>`.
- [ ] Dragging to Applications and launching shows no "unidentified developer"
      or "damaged" dialog.
- [ ] A terminal pane spawns and runs `ls`; a split pane spawns a second shell.
- [ ] The web preview column loads `https://github.com`.
- [ ] `claude mcp list` in a terminal outside Swarmterm shows `swarmterm` as connected (no tools), not as failed; inside a pane the agent joins the War Room.
- [ ] `echo $SWARMTERM_MCP_URL` inside a pane prints a loopback URL (a pane opened within ~10 s of a restart, while the previous MCP port is awaited, may print nothing: known limit, user guide).
- [ ] A War Room message reaches a second pane.
- [ ] Prompts for Desktop/Documents/Downloads access name Swarmterm and carry a
      readable explanation (the `Info.plist` usage strings).

## Windows release

Run against the installer produced by `npm run release:win`, ideally on a
machine that never built Swarmterm. Details in
[`release-windows.md`](release-windows.md).

- [ ] A freshly downloaded `…x64-setup.exe` shows SmartScreen's "Windows
      protected your PC"; **More info → Run anyway** proceeds.
- [ ] Standard: install completes per-user with no admin prompt; the app launches.
- [ ] Corp: the installer asks for administrator rights (UAC) and installs to
      `%ProgramFiles%\Swarmterm GN Corp\`; the app launches.
- [ ] A terminal pane spawns and runs `dir`; closing the pane leaves no
      orphaned shell in Task Manager.
- [ ] Uninstall via Settings → Apps removes the Start Menu entry.
- [ ] Silent install `…x64-setup.exe /S` and silent uninstall
      `"%LOCALAPPDATA%\Swarmterm GN\uninstall.exe" /S` work without prompts
      (docs/enterprise-deployment.md).
- [ ] `gh attestation verify <installer> --repo apoOooh/swarmterm-gn`
      succeeds for the published installer, also with
      `--bundle Swarmterm.GN_<version>.intoto.jsonl`.

## Tasks on Windows x64

Use disposable accounts and test projects. Follow the [native test setup](../remote/native/README.md#tasks-smoke-test-on-windows-x64)
for isolated queue checks. Repeat with the terminal host on and off.

- [ ] Verify both editions install `swarmterm.exe`, `swarmterm-host.exe` and
      `swarmterm-task.exe`. In a new PowerShell pane, run
      `& $env:SWARMTERM_TASK_RUNNER -ShowConfig -Json`. Compare the queue
      identity across two workspaces. Standard and Corp must be separate.
- [ ] Run a harmless test fixture that holds its worker open. Compare its
      PID, CPU grant and memory in **Tasks** and a second pane's `-Status`.
      Release it and check both output streams, the fixture's exit code,
      one finish record and an empty queue.
- [ ] In a disposable single-core setup, queue two jobs. Cancel the waiter
      and confirm it never starts. Abort the running tree only after
      confirmation. Verify descendants exit and no cores remain claimed.
- [ ] Compare the CPU pool with the machine's topology. Reserve one logical
      sibling and verify the whole core leaves the pool. Reset to automatic.
      Check command previews default off with a harmless marker command.
- [ ] Follow the [agent checks](task-guidance.md#isolated-verification) with
      enabled and disabled profiles. Deny a request, close a review and
      let another expire. None should run. Verify Enter cannot approve.
      Review and approve one harmless request. Verify a single execution,
      identical retry returning the existing task, and no access from a peer.
- [ ] Confirm `DisableRoutineCommands` blocks new MCP submissions and
      `DisableMcp` blocks guidance and all task tools. A plain shell retains
      ordinary runner access under its own permissions.
- [ ] On Standard, follow the [paired-phone check](../remote/native/README.md#paired-phone-and-native-task-runner).
      Verify whole-PC CPU and RAM and queue counts while a job runs in
      another workspace. Check temporary task labels, stale and missing
      samples, no command text, paths or process IDs, and no task controls.
      An older desktop should show **Update PC for Tasks** on the phone.
- [ ] After a test upgrade, verify a retained hosted pane keeps its staged
      runner and a new pane gets the new build. Follow the [rollback checks](remote-upgrade.md#tests)
      for versions with and without the runner.

## Content Security Policy (release build)

The release CSP has no dev-server entries and no `http:` images. In an
installed (or `tauri build`) app, check that none of these shows a blank
area or a CSP violation in DevTools:

- [ ] The app window loads (Welcome screen, fonts, icons, agent logos).
- [ ] Media panel, popup and zoom show images and play a video.
- [ ] Annotate opens an image and saves a marked copy.
- [ ] Markdown preview shows a relative image and an `https:` image (for
      example a README badge); an `http:` image now shows its alt text.
- [ ] HTML preview renders a project page with its CSS/JS; SVG preview works.
- [ ] Web preview and the popout window open an external site.
- [ ] Links open in the default browser; dialogs (open folder) work.

## No self-update

- [ ] GN shows no update controls or tray entry and makes no update
      requests. App name and application-data identifier are distinct.

## Agent state detection

- [ ] Claude pane: ask for a long task → dot turns yellow (working) while it runs.
- [ ] Claude pane: trigger a permission prompt (e.g. a Bash command without allow rules) → dot turns red (blocked) within ~1s.
- [ ] Answer the prompt, let the task finish while ANOTHER workspace is active → its workspace tab shows a green dot; switching to it and focusing the pane clears the green.
- [ ] Finish a task while WATCHING the pane → no green dot appears (goes straight to idle).
- [ ] Claude transcript viewer (ctrl+o): state does not flap while it is open.
- [ ] Codex pane: same working / blocked (Action Required) / done pass.
- [ ] OpenCode pane: same working / blocked (Permission required) / done pass.
- [ ] Plain terminal pane: yellow output dot behaves exactly as before.
- [ ] Respawn an agent pane (switch agent) → no stale dot; detection resumes after ~3s.
- [ ] Scroll an agent pane far up during a working task → dot still tracks the live bottom of the buffer.
- [ ] Settings → Appearance → **Highlight panes by agent state** on: a working Claude pane wears a yellow inner frame that turns orange over the chosen gradient, red on a permission prompt, green after finishing in the background (cleared on focus); idle and plain Terminal panes stay unframed; switching it off removes every frame at once.

## Notifications

- [ ] Agent blocks (permission prompt) in a background workspace → chime after ~1 s, no OS banner while the window is focused.
- [ ] Same, but with the window unfocused → chime + silent OS banner ("<Agent> needs your input").
- [ ] Agent finishes in a background pane → completion chime; banner only when window unfocused.
- [ ] Blocked flash that resolves within ~1 s → no chime.
- [ ] Blocked while you are watching that pane → nothing.
- [ ] Settings → Notifications: Sound off → banner still works; System off → chime still works; per-agent off → that agent is fully silent.
- [ ] macOS: first banner triggers the system permission prompt; denying it keeps chimes working.
- [ ] Plain Terminal pane never notifies.
- [ ] Bell: an agent in another workspace blocks → bell counter rises; the entry names workspace and pane; clicking it switches workspace, focuses the pane and clears the counter.
- [ ] Bell: type `exit 3` in a background shell pane → pane shows "Process exited", bell lists "Shell exited (code 3)".
- [ ] Bell: a drawered pane's entry restores the pane from the drawer; a closed pane's entry is shown disabled.
- [ ] Bell: Sound and System off → entries are still recorded.
- [ ] Bell: a backend alert ("MCP server stopped" / "Voice input failed") shows its reason under the title and is not disabled; clicking it only marks it read.


## Voice companion (SWA-42)

- [ ] Settings → Voice → buzzkey on a profile without buzzkey: "Not installed"; Install downloads, verifies and installs into `%LOCALAPPDATA%\Programs\buzzkey`; state becomes "Installed, not running".
- [ ] Start → buzzkey's tray icon appears; after the first dictation the state reads "Connected — buzzkey <version>".
- [ ] Quit (buzzkey with `quit` capability) closes it; an older buzzkey shows the tray hint instead.
- [ ] Check for update on the newest version → "Up to date"; Update over a running buzzkey quits, swaps and restarts it.
- [ ] Autostart switch on/off adds/removes `HKCU\…\Runuzzkey`; buzzkey's own tray toggle shows the same state.
- [ ] With whisper-key running, the section offers no action.
- [ ] Release build: no "testlab key" notice; a release signed with the buzzkey release key installs (SWA-63).

## Account profiles (SWA-9)

- Add one Claude Code and one Codex profile through Settings > Accounts; verify their names and configuration folders survive an app restart.
- Create multiple panes using a fixed profile. Verify every pane of that CLI uses it, with matching header and terminal-list labels. The account selector offers no Round robin.
- Use Log in only with a dedicated test profile. Verify the pane runs the normal CLI login command with that profile's configuration; never enter credentials in Swarmterm settings.
- Resume a recorded conversation from each profile and confirm its history belongs to the selected profile. Filter the sessions dialog by account.
- Save a workspace with an exact profile-bound session, quit, restart and restore. Verify both its account and conversation identity survive.
- Remove a profile, then restore its saved workspace. Verify a warning appears and its pane starts a fresh conversation using Default. Configuration files and already running panes must remain intact.
- Change a pane's account. Verify the agent restarts and no old conversation is resumed under the new profile.

## Account pools (SWA-111)

Use dedicated test accounts; never real work accounts. The Skip, wait and
notification checks need a free target: after a switch the account just left
is skipped until its window resets, so with two accounts wait for that reset
(dots on the pool card) or use three accounts.

- Settings > Accounts > **Create pool** on a fresh profile: the terms-risk confirmation appears once; after confirming, a second pool needs no confirmation (also after a restart).
- Create a pool with Default and one profile, reorder with the arrows, set threshold 50 and **Notify me only**, save. The card shows both accounts with a dot each; a Codex profile is not offered in "Add account".
- Put a Claude Code pane on an account outside the pool into it from the account menu: it switches to the pool's first free account; the label reads `Pool › Account`. **Leave pool** keeps the account; picking a fixed account leaves the pool.
- With usage above the threshold on the current account: the header shows Preparing, the agent gets the wrap-up notice once, then Waiting for idle and Switching; the conversation continues on the next account with one continue prompt. The bell and a notification report the switch.
- With every other account above the threshold (all dots red): the header shows **No free account** (tooltip: next free time), the bell lists one entry per limit window, the pane keeps working. Switch now and Skip are greyed out with the reason.
- **Skip** names the next account and passes it over; **Pause rotation** shows Paused and stops a new cycle; **Resume rotation** brings it back.
- With every account at its limit (or: threshold only above the current account → Preparing → **Skip** the only target): the header shows "Resumes HH:MM"; **Cancel wait** ends it. With "Wait for the reset and continue", sleep the PC past that time: the pane continues without asking.
- Settings > Notifications > Account pool: switching a switch off silences chime and system notification for that event; the notification center still lists it.
- The **Subscription usage** header item shows `5h … · 7d …` for Claude Code and Codex panes with a sample; it can be hidden in the header layout.
- With disposable profiles, queue B while working. Remove B, pause or leave the pool before idle. Verify no switch to C. Repeat during staging and verify the destination has no new published conversation.
- Change the target login, active session or selection during the Claude ownership prompt. Check that the remaining confirmation is manual. Never approve a real organization share for this test.
- On a paired phone, choose a pool containing a profile past row 32. Check the same profile on both devices. Edit the pool on the PC while the phone editor is open and verify the stale save is rejected. Reverse the device order.
- Resume a copied Codex rollout. Only new main-quota events should appear on the destination. Check both window ages after a partial update.
- Set `HKCU\Software\Policies\SwarmtermGN\DisableAccountPool` = 1 and restart: no pools are listed, Create/Edit/Delete and the pool menu items are greyed out, `account-pools.json` is unchanged; removing the value brings the pools back. Corp build: same without any registry value.

## Account and agent handoff (SWA-22)

- Open a Claude pane's Handoff brief, click **Hand off…**, pick a Codex
  profile and **Start pane**. A new Codex pane opens in the same folder; the
  old pane is unchanged. **Send brief** stays disabled until it runs.
- Press **Send brief** while typing in the new pane: the dialog shows the
  typing hold; after you stop and clear the line, the brief arrives once and
  is submitted. The bell lists "Handoff brief delivered". Double-clicking
  Send never pastes twice.
- Start a handoff with an account whose CLI fails to start (or close the new
  pane before sending): the dialog shows "Not sent", the bell lists the
  failure, and nothing is retried.
- Usage reads "Usage unknown" with a time; a limit message in the old pane
  shows only as an unverified hint.

## MCP catalogue (SWA-11)

- Open Settings > MCP. Select each Default account and a dedicated named Claude Code/Codex profile; verify configuration additions target only the selected account.
- Add Playwright and verify its generated argument list contains `--headless`. Adding a definition must not launch a process, download a package or open a login/browser window.
- Add GitHub or Context7. Verify the configuration contains the official remote endpoint without a token. Authenticate separately in the agent CLI when testing connectivity.
- Add a definition twice through the typed command; verify the second call leaves file contents unchanged and the UI shows Configured. This status means configuration is present, not that a connection was tested.
- Put a different definition under the same server name in an isolated test profile. Verify Existing configuration appears and an attempted add preserves the existing definition. Foreign servers, unrelated fields and TOML comments must remain intact.
- Filesystem: try a missing directory, a relative path and a path containing shell metacharacters. Verify an error appears and the file remains unchanged. Then choose existing absolute directories, including one containing spaces; verify the saved argument list matches them.
- Create a malformed JSON/TOML test config. Verify inspection/addition reports an error without modifying it. Test only a dedicated profile's files.
- Verify settings contain no password/token inputs and inspect responses expose only catalogue IDs, statuses and version, never headers or foreign environment values.
- Start a new pane only when intentionally testing the configured MCP server. Use the agent CLI to check connectivity, manage authentication or remove definitions. Package downloads by `npx`/`uvx` at this stage are separate from adding configuration in Swarmterm.

Automated native config/UI check against an already running Dev app: `node scripts/check-mcp-catalog-native.mjs`. It creates isolated test profiles, preserves foreign entries, checks idempotence/conflicts/directory validation and removes only its own profile metadata. It does not start MCP servers or authenticate.

## Custom shortcuts and actions (SWA-10)

- Record a new sidebar chord, close Settings and press it in a terminal. Check
  that it toggles once without sending control bytes. The old chord should reach
  the shell again. Hold the new chord: no repeated toggles or leaked input.
- Record a chord already used by another action. Check the conflict error;
  Escape cancels recording while keeping Settings open. Unbind and Reset, then
  restart and verify the persisted choice. A conflicting Reset is rejected.
- Create a four-pane mixed Claude/Codex recipe. Verify every pane starts on the
  Default account; run from its shortcut and its Run button.
- Save an action containing workspace and split steps. Verify step order. An
  unavailable recipe folder or CLI aborts before any workspace is created.
- Leave a dirty file open, open the composer and type in its folder field.
  File save/Markdown chords must not change the hidden document. Return to the
  editor and check its current save and preview bindings.
- Verify action persistence contains only names, chords and recipe/action steps,
  with no startup commands, prompt text, terminal output or credentials.

Native check against a stable, running Dev app:
`node scripts/check-custom-shortcuts-native.mjs <existing isolated test folder>`.
It restores previous shortcut settings and removes only its own workspaces.

## Built-in speech recognition (SWA-38)

- [ ] Settings → Voice: download **Base**; the bar fills, the row then reads "downloaded".
- [ ] Enable built-in speech; the pane header shows a microphone.
- [ ] Click into a shell, Ctrl+Shift+Space, say a sentence, Ctrl+Shift+Space: "Listening…" then
      "Transcribing…", the sentence arrives as a draft (no Enter).
- [ ] Start again, click the pill's Stop: nothing is typed.
- [ ] Windows microphone access off for desktop apps: the bell reports "no microphone available".

## Process priority

Use Task Manager → Details → "Base priority" (or Process Explorer).

- [ ] Default (Strict): agent pane, let the agent run `cargo build -j 8` → cargo/rustc "Low", the agent CLI and its
      shell "Below normal", Swarmterm "Normal". Typing in another pane and the desktop stay smooth.
- [ ] Terminal pane: `cargo build` directly in the shell → cargo "Low", the shell "Below normal".
- [ ] In a pane, `powershell -c "$p=[Diagnostics.Process]::GetCurrentProcess(); $p.PriorityClass='Normal'; $p.Refresh(); $p.PriorityClass"`
      prints "BelowNormal".
- [ ] npm-installed Claude Code (`node …\@anthropic-ai\claude-code\cli.js`): its `node` "Below normal", a build it
      starts "Low".
- [ ] Settings → Terminal → Process priority → **Agent at normal**: the running agent and shell turn "Normal" at once,
      the running build stays "Low".
- [ ] Pane priority **Low (idle)** (Strict): the whole pane turns "Low" at once.
- [ ] **Cap CPU per pane** at 25 %: a `cargo build -j 16` stays near 25 % total CPU in Task Manager.
- [ ] **Off**: running pane processes return to "Normal"; new builds stay "Normal".
- [ ] Workspace ⋮ → untick **Lower build priority** → that workspace's processes return to "Normal".
      Reopen the saved workspace: still unticked.
- [ ] Settings → Terminal → **Run terminals in the terminal host** on, new pane → same results as above.
- [ ] Fresh profile: Settings → Terminal → **Run new panes in the terminal host** is on, and a new pane runs in
      `swarmterm-host.exe`. A profile that had it switched off keeps it off.
- [ ] Installed build, terminal host on, a pane open: `swarmterm-host.exe` runs from
      `%LOCALAPPDATA%\<app id>\host\<version>-<hash>\`, not from the install directory. Install a newer build
      over it while the pane runs: the installer finishes without a file-in-use prompt. Start the new build: the
      old pane reopens (saved workspace) on the old host, a new pane starts on a second host, and Settings →
      Terminal names the old host. Close the old pane: ten minutes later the old host has ended, and the next
      start removes its folder.
- [ ] Upgrade from a build with the old "Lower build priority" switched off → mode shows **Off**.

## Quit with the terminal host

- [ ] Terminal host off, tray → **Quit** → quits without asking, as before.
- [ ] Terminal host on, `ping -t localhost` in a saved workspace, tray → **Quit** → *Keep terminals running?*;
      **Cancel** and Esc keep Swarmterm open, panes unchanged.
- [ ] **Close all** → Swarmterm quits, Task Manager shows no `ping` left, `swarmterm-host.exe` exits.
- [ ] Choose **Keep running** with session restore enabled. Verify `ping` keeps
      running under `swarmterm-host.exe`. Restart Swarmterm. The unpinned
      workspace reopens automatically and the pane is still counting.
      Wait two minutes and verify it stays open.
- [ ] Keep running with an unsaved file open → the unsaved-changes prompt comes first.

## Diagnostics (SWA-85)

- [ ] Settings → Terminal → Diagnostics: **Write a dump when the window stops responding** is off by default; the
      choice survives a restart (`diagnostics.json`). The description shows the folder `%LOCALAPPDATA%\<app id>\diagnostics\`.
- [ ] Switch on, freeze the UI thread for more than 4 s (testlab scenario or a debug hook): exactly one
      `ui-stall-<n>.dmp` appears, `ui-stalls.log` gets one line, and the window recovers. Switch off: a further stall
      writes the log line but no dump.
- [ ] Open an image just under 32 MB in the Media tab: it shows and the window stays responsive. An image over 32 MB
      shows *Open in default app* instead (no freeze); a long video still plays and seeks.

## Administrator policy

Use a test key under HKCU (if `reg add` is denied, run it from an elevated prompt). Quit Swarmterm from the tray and
start it again after every change; remove the key at the end:
`reg delete HKCU\Software\Policies\SwarmtermGN /f`.

- [ ] No key: Settings shows no "Managed by your administrator" box; everything works as before.
- [ ] `reg add HKCU\Software\Policies\SwarmtermGN /v DisableBypassModes /t REG_DWORD /d 1 /f` → Settings lists it;
      Bypass/YOLO greyed out in Default launch mode and in the pane header menu; the "Spawned workers inherit" switch
      is off and greyed. A saved workspace with a Bypass pane restored → that pane shows "Launch refused … DisableBypassModes".
- [ ] Settings → Terminal → Agent safety → **Spawned workers inherit Bypass/YOLO** (no policy): on, Claude pane in
      Bypass asks `worktree.spawn` → the worker starts in Bypass with the red badge. Off → worker starts in Default.
- [ ] **Blocked prompt (SWA-88, real Claude, data-shield guard on):** in a Claude pane inside the guarded
      workspace, send a prompt with a test IBAN → the original disappears from the input box, the masked
      prompt appears and is sent; no clipboard copy, no "done" announcement or bell entry for the blocked one.
      "Put back, I press Enter" → masked prompt stands unsent. Type a character right after Enter → nothing is
      replaced, the pill offers **Copy masked prompt**. `DisablePromptResubmitSend` = 1 → "send" is greyed and
      the prompt is only put back; `DisablePromptResubmit` = 1 → the select is greyed, nothing is put back.
      Needs the **installed** release build (first: 1.28.0) and a data-shield guard released after the
      SWA-88 merge: Claude's `--hook` entry runs the installed exe (dev builds defer), and an older exe
      sends no prompt fingerprint, so nothing is resubmitted from a `tauri dev` run.
- [ ] `DisableWarRoomExecute` = 1: the Agent safety execute switch is greyed; an agent's `war_room.send` execute is
      refused with a message naming `DisableWarRoomExecute`; probe still works.
- [ ] `DisableWarRoom` = 1: the War Room tab shows "Managed by your administrator", the execute switch is greyed,
      and an agent's `war_room.list_peers` / `send` / `read_inbox` / `read_peer` / `wait_peer` are refused with a
      message naming `DisableWarRoom`.
- [ ] MCP bearer: in a pane, `$env:SWARMTERM_SESSION` differs from the pane's terminalId; a request to `/status` with
      `Authorization: Bearer <another pane's terminalId>` answers 401; after a respawn the old secret answers 401.
- [ ] `DisableWorktreeSpawn` = 1: `worktree.spawn` is refused naming the policy.
- [ ] `DisableMcp` = 1: new panes have no `SWARMTERM_MCP_URL`; `~/.claude.json` has no `swarmterm` entry after start;
      Settings → MCP switches are off and greyed.
- [ ] `DisableCompanion` = 1: Settings → Voice → buzzkey Install / Check for update greyed; no update toast; autostart
      can be turned off but not on.
- [ ] `DisableModelDownload` = 1: speech-model Download buttons greyed; downloaded models still selectable.
- [ ] `DisableRoutineCommands` = 1: "Shell command" kind is greyed in the routine dialog; an existing command routine
      fails with the policy message in its last result.
- [ ] `DisablePreviewBrowser` = 1: the right panel's Preview shows "Managed by your administrator"; an agent's
      `browser.open_preview` is refused.
- [ ] `DisableHangDumps` = 1: Settings → Terminal → Diagnostics shows the dump switch off and greyed out ("Managed by
      your administrator"); a long stall writes the log line but no `.dmp`. The Corp build shows it locked without a key.
- [ ] `reg add … /v EnvPolicy /t REG_SZ /d strict /f` and `reg add … /v EnvAllow /t REG_MULTI_SZ /d CORP_X /f`:
      the Environment controls are greyed, `set` in a new pane shows only system variables plus `CORP_X`.
- [ ] `DisableMcp` = `REG_SZ "1"` (wrong type): fails closed, MCP is off; the app log has `policy: DisableMcp: expected REG_DWORD … treated as 1`.
- [ ] Same value under HKLM = 0 and HKCU = 1 (elevated): HKLM wins, the policy is off.

## Remote control pilot

- [ ] Enable both phone notifications on two paired PCs. With Remote in
  the background, let two questions arrive in the same chat and answer
  only the first at the PC. Open Remote on that PC and verify only the
  first alert closes. Repeat for an admin request and a delayed push.
  Keep an alert from the other PC and a test alert visible. Disconnect
  during a check and confirm that a late reply closes nothing.

- [ ] Start fresh Codex and Claude Code sessions from Remote. Before the
  first turn, check that Chat opens and the composer is available. Switch to
  Live output, let history arrive and verify the view stays put. Back should
  return to Chat.
- [ ] With test profiles, join a pool from a Claude Code pane showing a
  scheduled usage-limit retry. Verify that the switch and both verified
  copy prompts complete without pressing Esc or Enter. Check the destination
  and conversation. Check that the interrupted work continues once. Repeat
  with a pool that excludes the original account and a pane narrow enough
  to wrap the login. Try again with a draft, a different question and an
  unexpected recipient. Each must still require user attention.

- [ ] In paired Claude Code and Codex chats, compare account labels,
  5h and 7d usage, reset times and sample ages with the PC. Check a
  missing reading, cancel a confirmation, then queue a busy switch.
  Verify the hold, cancellation, pool departure and eventual safe switch.
  Change tasks during confirmation and verify the phone withdraws it.

- Start with a new profile and check that no gateway connection is made.
  Verify that Corp and the DisableRemoteControl registry lock prevent use.
- Enroll and pair as described in the user guide. Reject a mismatching code,
  try an expired QR, and check a second SSO account cannot see the PC.
- Check Claude Code and Codex with the built-in PTY and Windows terminal host.
  Compare live, saved and recent names with the PC. Read past 8 MiB and
  1,500 rows using scrolling and the button. Check sparse pages, an omitted
  oversized line, a live append, a blank read and position on reconnect.
  Check Unicode, tool groups, subagent names and errors on iOS and Android.
- In live, saved and recent Claude Code and Codex chats, open a tool group
  and then a shell command, a file edit, a search, a failed call and a call
  that is still running. Check the summary, the command with its output, the
  diff, the error and that the running call fills in. Scroll up for earlier
  pages and wait for new replies: open entries must stay open and in place.
  Check a long output on a narrow phone and with a screen reader.
- Open live and saved chats on narrow and wide screens. Check only the
  chevron remains in the header. Reveal Back, Live output or Resume,
  collapse again and verify the reading position and draft survive.
- Scroll through several screens of live terminal history as output arrives.
  Check the first retained row, Latest, and paging in a clipped Claude dialog.
  The selected option must stay unchanged while paging.
- Send identical messages with delayed transcript writes. Check the clock,
  one check and two checks, with one bubble per send. Check phone-held and
  CLI queues separately. Change the queue before confirming **Send now**.
  Verify the old confirmation expires and no text is pasted twice.
- Preview a recent session from an idle pane and resume it there. Verify the
  terminal restarts in place and the prior draft stays separate.
- In an isolated project, use `@` for a file with spaces and a directory.
  Check the inserted paths, local ignore rules and exclusion of junctions.
- On a phone, choose files, paste a screenshot in the editor and try
  **Paste screenshot** with clipboard permission granted and denied.
  Check removal and the four-file and 8 MiB limits. Send without text,
  then with text. Verify exact bytes in temporary storage and one delivery.
  Disconnect mid-upload, change tasks and type locally during separate
  attempts. Check no automatic resend and verify cleanup on normal exit.
- In idle Claude Code and Codex panes, reveal the header and compare the
  model and effort with the CLI. Change them on the PC and check the phone
  follows. Change them from the header. Check a pane without a status line.
- Type / with a custom command and skill in the profile. Check both are
  listed for Claude Code, search works and an unlisted command is sent.
  In a narrow ongoing Codex pane with a wrapped [default] footer, change
  model and effort using both the picker and /model. Verify both on the PC.
  In a named Claude chat send a long draft while busy. Check it scrolls
  above the field and submits once without a manual Enter.
  With Claude's automatic usage retry and an unsent scrolled draft,
  check that the phone shows the draft without menu keys. Queue an
  account change, verify the hold and confirm only on a disposable draft.
  Pass --retry-draft to remote/native/run.mjs to replay this case.
  Open /model, /effort, /config and /permissions. Check the phone moves
  to Live output, every key works and Esc returns to the message field.
  Check that permission choices ask first. Type on the PC while a menu is
  open and verify the next phone key is refused.
- Trigger a tool approval and a plan approval. Open **Show screen** and
  check **Down** and **Up** move the selection. Tap **Enter**, change the
  selection on the PC and verify the phone cannot confirm the old choice.
  Check both Enter and **Decline** ask first. Repeat with a repository
  trust request open before the phone connects.
- Open a dialog on the PC (for example /config or Rewind) while the agent
  is idle, then while it works, once before the phone connects. Check the
  phone shows it, offers **Close with Esc**, asks first and then sends.
- Send from the phone in every permission mode, in a narrow pane, with and
  without a status line, one line, ten lines, a message ending in @file and
  a harmless shell command such as !echo hi. Check each arrives once. Also
  send a single letter while the agent works.
  Repeat one message, **Send it**, **Clear it** and one menu key with the
  window closed to the tray for more than five minutes.
- Leave text in the message field on the PC. Check the phone offers **Send
  it** and **Clear it**, asks first and does what it says. Break the
  connection during a send and finish the text from the phone.
- In an isolated offline session, type / and compare the two providers.
  Check that picking a command only edits the draft. Send a goal and
  verify the exact text and one Enter. Cancel and confirm clearing it.
  Repeat with Codex persistent mode. Verify a busy pane, open menu or
  local draft prevents execution and the command never runs later.
- Send and steer in Live output. Answer a free-text question, then send
  while a permission menu is visible. Check no keys arrive. Cancel one
  waiting message and resolve the menu locally to release another once.
  Repeat with disconnect and navigation. Check recovery without auto-send.
- Cancel then confirm a highlighted choice, interrupt, pane close and
  workspace restore. Check Cancel has focus and closing the last pane warns
  about the workspace. Change tasks or layouts during approval, including
  a deferred desktop close, and verify stale requests fail.
- With the Android or iOS keyboard open, tap the message field, dictate or
  paste a long draft and edit the middle. Check internal scrolling, **Send**
  and **Interrupt** during work. Verify a failed send keeps the expanded
  draft and a confirmed send shrinks it. Type again without dismissing the keyboard.
- Start a new session, write a draft before it has a session ID and send the
  first message from the PC. The draft stays and **No messages yet** gives way
  to the message.
- Scroll a long list on narrow and wide screens. Check the pinned creation
  bar and **+** in a workspace and chat. Verify the selected workspace,
  keyboard access and guidance when no workspace is open.
- Start both agents with Default, a named account and an inherited setting.
  Create a named workspace in the source folder. Check desktop focus and
  that only the confirmed new pane opens on the phone. Dismiss during
  creation and delay a reply. Check for late navigation and duplicate panes.
  With an older PC, check manual selection without an account picker.
- Try a wide table, coloured code, Copy code, an oversized plain reply and
  an external Markdown image. Verify no image request reaches the host.
- Use synthetic gallery files in two panes. Verify the in-app count, 12-item
  limit and exclusion of Ctrl+click-only, clipboard and marked files. Verify
  visible image previews load automatically and videos show a film icon.
  With a multi-megabyte image, verify the original loads only on tap. Use
  buttons, swipes and arrow keys between an image and video. Try a bad
  signature, an oversized file, a changed file and an unsupported codec.
- Open a large screenshot at **Actual size**. Pan by touch and arrow keys.
  Choose **Fit image** and verify the whole image returns without a new transfer.
- Cancel mid-transfer, then repeat with a pane switch, disconnect and
  revocation. Verify loading stops and stale previews never reappear.
- Enable desktop broadcast, select another workspace, and send from the phone.
  Exactly one agent should receive the prompt. Confirm focus stays on the PC.
  Type locally during delivery, then repeat during a respawn. The delayed
  Enter must never land in a replacement process.
- Open the same PC in a second tab and duplicate the first one. Both show
  **In use elsewhere** and connect only after **Use here**. The first tab
  then shows the same message and does not take the PC back by itself.
- Leave a chat with a draft, sign out in another tab or wait an hour with
  the PC off. Check **Signed out** appears, sign in again and verify that the
  chat, its position and the draft return.
- Put the PC to sleep for a few minutes with a chat open on the phone and wake
  it. The phone must come back within about 20 seconds without a tap. Repeat
  with Wi-Fi to mobile data on the phone and with a cable pulled on the PC.
- Keep the PC window in the tray for ten minutes with a chat open on the
  phone. Messages and output must still arrive within seconds.
- Switch a pane's account from the phone, once idle and once while the agent
  works. Check the switch really happens on the PC. Close a workspace that
  asks on the PC, confirm there and check it closes.
- Change networks, restart the gateway, hide to tray, lock and wake the PC.
  Verify reauthentication and that no prompt is automatically sent twice.
  Test revocation from each side and confirm desktop sessions stay alive.

### Admin requests

Use a throw-away Linux machine with a made-up user and password, never a real
server. Repeat with classic sudo, with sudo-rs and with a `NOPASSWD` rule.

- [ ] On the machine itself run `src-tauri/src/admin/testing/linux_check.py`
      (see its header). It must end with "all checks passed".
- [ ] Add the machine in Settings → Remote control → Admin requests. The
      fingerprint matches `ssh-keygen -lf` on the machine.
- [ ] Have an agent call `admin.request`. Phone and PC show the same request.
      A wrong password shows "2 attempts left". The right one opens the session
      and `sudo-run id -u` prints 0. Phone and PC show the session.
- [ ] Choose End now on the phone, then repeat with the PC, by closing the
      pane and by quitting Swarmterm. The socket is gone each time and a
      running root command has stopped.
- [ ] Deny a request. The next `admin.request` is refused.
- [ ] Pull the network cable while the session is open. The broker is gone
      after about 90 seconds.
- [ ] Replace the machine's host key. The request fails with the host key
      message and no password reaches the machine.
- [ ] Search the diagnostics folder, the app data and the server's journal for
      the made-up password. It is nowhere.
- [ ] Type a password on an Android and an iOS phone, also by pasting from a
      password manager. Switch apps: the field is empty on return.
- [ ] Open a session from Chrome on Android and from Chrome on a computer. The
      browser does not offer to save the password and lists nothing for the
      site under its saved passwords.
- [ ] While an answer is being tried, Deny on the phone ends it.
- [ ] Type half a password on the PC and deny on the phone. Keep typing: nothing
      appears in a terminal and the card goes away two seconds later.

### Remote before Windows sign-in

Use a test PC with its own pairing and console access. Follow the
[setup](remote-before-login.md#set-up).

- [ ] Install works in an ordinary pane, with one administrator prompt and no
      password. Refusing the prompt changes nothing. The check says `Ready.`
- [ ] Rehearse: the phone reaches the Recovery session, the app comes back.
- [ ] Restart and stay at the sign-in screen. The phone shows the saved
      sessions within three minutes. The worker runs as the right user in
      session 0 with medium integrity and without administrator rights.
- [ ] Start a new session from the phone with each CLI and account. After
      signing in they are saved workspaces and still run.
- [ ] Before signing in, run `cmdkey /list` in a session and read a saved
      password with a program. After signing in all saved passwords are there.
- [ ] Restart once without saved sessions and once after renaming the folder of
      a saved one. The phone reaches the Recovery session.
- [ ] Rename `node.exe` and start Swarmterm. Check the bell after five minutes for the background check warning.
- [ ] A pane in plan mode, one in Bypass or YOLO and one without a choice come
      back in that mode. With `DisableBypassModes` the second one is missing
      and `remote-boot.status` says why.
- [ ] Send a prompt to Claude Code and to Codex, answer a permission dialog
      and verify Interrupt stays hidden before sign-in. Check that both CLIs find their login.
- [ ] Repeat with the network unplugged at start and plugged in later.
- [ ] End the `node` process. The worker returns within a minute.
- [ ] Sign in. The same process ids, complete output, one gateway connection,
      no second session. A new pane runs in your session, not in session 0.
- [ ] In Claude Code from before sign-in, `/mcp` lists the Swarmterm tools within
      a minute after signing in. A Codex pane has them after restarting it.
- [ ] End one of the sessions while the desktop opens. No dialog appears.
- [ ] Sign in within the first 30 seconds after a restart.
- [ ] End the service's process in Task Manager. It returns, the sessions run on.
- [ ] After signing in, run `/clear` in one of these sessions, send nothing and
      sign out. Remote returns with that pane. Sign in again: the desktop takes
      it over without a dialog.
- [ ] Before signing in, start a session from the phone. Sign in, sign out, and
      check that the phone reaches the same process again (same session, no
      second copy).
- [ ] Before signing in, suspend the worker's `swarmterm-host.exe` (folder ending
      in `-boot`, for example with Process Explorer). At sign-in a dialog
      appears. "Try again" works after resuming it. Suspended again, "Start
      anyway" ends it and each session runs once.
- [ ] Revoke the phone, restart, sign in. The desktop opens normally.
- [ ] End `swarmterm.exe` in Task Manager with a pane of your own open. The
      phone gets new sessions within two minutes. Start Swarmterm again, all
      panes are there. Sign out: Remote returns.
- [ ] Choose Quit in the tray. Remote stays off until the next restart, then
      returns.
- [ ] Shut down with Fast Startup on, then start the PC. Note whether Remote
      returns. Repeat after choosing Quit before the shutdown.
- [ ] Let the PC sleep before signing in and wake it. Remote reconnects.
- [ ] Install a newer version while the worker runs. No file is locked. After
      it the service runs again and the phone reaches the PC at the next restart.
- [ ] Disable, then restart. No worker, no service, the pairing still works.
- [ ] Corp: the installer contains no `swarmterm-boot*` file.

### Remote agents after branching a Claude session

Resume a copied agent in a branched Claude session and start a nested reviewer.
In Remote, open Agents and verify that the resumed agent appears once. Open it
and read messages from both sides of the branch. Open the reviewer and return
via the breadcrumbs. With an absent parent file, expect a partial tree and an
independently verified child at the top level. Unrelated sessions must stay
hidden. Discovery reads only the current subagents directory and looks for
branch metadata in the first and last 8 MiB of the current transcript.

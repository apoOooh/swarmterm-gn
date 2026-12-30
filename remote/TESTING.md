# Remote checks

Run from the repository root with Node 24. Install the root dependencies with
`npm ci` and gateway dependencies with `npm ci --prefix remote/gateway`. In the
shared Windows workspace, run each build or test through the task queue.

## Continuous integration

The frontend job runs the desktop remote tests with root `npm test`. It also
installs the gateway from its own lockfile with scripts disabled, verifies
package signatures, builds the phone UI and runs `npm --prefix remote/gateway test`.
That package runs Node's auth, relay and Chromium phone tests. The supply-chain
job audits both production dependency trees at high severity and above.

The Windows job includes Rust unit tests. Coverage reports, Firefox and WebKit
smoke runs and the isolated Windows app and terminal host checks below are local.

## Unit coverage

| Command | Scope |
| --- | --- |
| `npm run remote:test` | Vitest tests under `src/remote`, without instrumentation. |
| `npm run remote:coverage` | Same tests with V8 coverage of non-test `.ts` files in `src/remote`, the desktop IPC wrappers `src/tauri/remote.ts` and `src/tauri/remote-titles.ts`, and the pure mobile draft reducer `remote/web/drafts.ts`. |
| `npm run remote:coverage:gateway` | Node's test runner with coverage of `auth.mjs`, `relay.mjs` and `push.mjs` from the gateway auth, relay and push tests. |

The TypeScript command prints a table and writes HTML and a JSON summary to
`test-results/remote-coverage/`. The gateway command prints its own report.
These reports exclude React panels, the phone UI and browser transport, gateway
startup, and Rust. Keep their denominators separate.

For the desktop Rust library, install cargo-llvm-cov and the matching
`llvm-tools-preview` Rust component, then run on Windows x64.

```powershell
cargo llvm-cov --manifest-path src-tauri/Cargo.toml --package swarmterm --no-default-features --lib -- remote
```

The final `remote` filters test names. Inspect the individual file rows for
`remote.rs`, `remote/pages.rs`, activity parsers, `remote_files.rs`, `remote_titles.rs` and
`remote_catalog.rs`. The library total includes unrelated code.

## Integration checks

The gateway package also runs the Node suites for page reconciliation,
longer sequences and tool grouping. Run them directly with
`node --test remote/gateway/mobile-history.test.mjs remote/gateway/mobile-history-sequences.test.mjs remote/gateway/mobile-activity.test.mjs`.

Build the mobile app once. The browser suite defaults to Chromium when
`REMOTE_BROWSER` is unset. Install only the engines you intend to run.

```powershell
npx playwright install chromium firefox webkit
npm run remote:build
$previousBrowser = $env:REMOTE_BROWSER
try {
  foreach ($engine in 'chromium', 'firefox', 'webkit') {
    $env:REMOTE_BROWSER = $engine
    node --test remote/gateway/mobile.test.mjs
    if ($LASTEXITCODE) { throw "Mobile checks failed on $engine" }
  }
} finally {
  $env:REMOTE_BROWSER = $previousBrowser
}
```

All engines use a narrow viewport and touch input, including a tap on Send.
Firefox lacks Playwright's `isMobile` emulation. These desktop browser runs
cannot verify on-screen keyboard behavior on hardware, device-specific gestures
or iOS Safari.

For layout changes, inspect each affected view with touch and keyboard input.
Check the compact and expanded composer, long filenames with one to four photos,
the session sheet, nested dialogs and the short landscape layout. Tab through
controls, including confirmation buttons, with the on-screen keyboard open and
closed. Check that the entire focused control stays visible and that Escape
returns to a usable control. Verify that tapping Send leaves the compact field
ready for more input without a second outline inside the composer.

`mobile-connection.mjs` cuts the network without a close, takes the PC over
from a second tab, expires the session and leaves a request unanswered. Real
sleep, network switches and the browser's behavior in the background still
need a phone.

`push.test.mjs` and `mobile-push.mjs` replace the push service and the browser's
push manager. No test contacts a push service. Real delivery, the permission
prompt, a closed browser and a Home Screen page on iPhone need a phone.

`pwa.test.mjs` serves the build with the headers of the vhost and asks Chromium
whether the page can be installed. `mobile-pwa.mjs` covers the install card, reload
and update, and pasted pairing links. The install prompt, the app window and
iPhone's `navigator.standalone` are simulated. A real installation, Samsung
Internet, copying a link with the iPhone camera, the separate storage on iPhone and
the name shown on a notification need a phone.

Browser tests cover the collapsed chat header, reference insertion,
permission denial, file staging and interrupted uploads. `mobile-data.mjs`
covers new sessions without a transcript, desktop previews, chunk sizes and
incomplete session lists. Previews are rendered by real WebView2 only in the
Windows smoke. The Windows
smoke also verifies project search and exact temporary bytes using an
isolated folder and a synthetic paste event. Check real clipboard
permission prompts and the system file picker separately on a phone.

The browser smoke uses the built phone UI and an in-memory gateway with a
synthetic identity and desktop peer. For the Windows desktop, follow the
[isolated native smoke instructions](native/README.md) for both the in-process
and hosted terminal modes, including the dedicated app identifier. These are
behavior checks independent of unit coverage. Neither smoke requires production
credentials or a live identity provider.

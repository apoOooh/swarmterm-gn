# Remote checks

Run from the repository root with Node 24. Install the root dependencies with
`npm ci` and gateway dependencies with `npm ci --prefix remote/gateway`. In the
shared Windows workspace, run each build or test through the heavy queue.

## Unit coverage

| Command | Scope |
| --- | --- |
| `npm run remote:test` | Vitest tests under `src/remote`, without instrumentation. |
| `npm run remote:coverage` | Same tests with V8 coverage of non-test `.ts` files in `src/remote`, the desktop IPC wrapper `src/tauri/remote.ts`, and the pure mobile draft reducer `remote/web/drafts.ts`. |
| `npm run remote:coverage:gateway` | Node's test runner with coverage of `auth.mjs` and `relay.mjs` from the gateway auth and relay tests. |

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
`remote.rs` and `remote_catalog.rs`. The library total includes unrelated code.

## Integration checks

Install Playwright Chromium with `npx playwright install chromium`. Build the
mobile app before running its browser smoke test.

```powershell
npm run remote:build
node --test remote/gateway/mobile.test.mjs
```

The browser smoke uses the built phone UI and an in-memory gateway with a
synthetic identity and desktop peer. For the Windows desktop, follow the
[isolated native smoke instructions](native/README.md) for both the in-process
and hosted terminal modes, including the dedicated app identifier. These are
behavior checks independent of unit coverage. Neither smoke requires production
credentials or a live identity provider.

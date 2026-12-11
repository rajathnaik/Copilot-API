# ModelBridge repository guidelines

## Architecture

- This is a clean-slate rebuild. Do not restore the legacy Gateway/Connector
  shells, compatibility entry points, automatic state imports or old release
  workflows to accelerate implementation.
- Preserve the original direct Copilot device OAuth, token exchange, discovery
  and forwarding approach. Reuse its protocol translators; do not introduce
  the Copilot SDK or replace conversations with lossy prompt serialization.
- `apps/modelbridge/` owns Electron, IPC, profile composition, UI,
  tray and external CLI processes. Its new app ID is
  `com.rajathnaik.modelbridge`. Install and data folders are chosen in the
  installer (defaults `C:\MB\ModelBridge` and `C:\MB\Data`; an existing
  `%APPDATA%\ModelBridge` profile is kept in place). Development runs use
  `%APPDATA%\ModelBridge`. The data folder is recorded in
  `HKCU\Software\ModelBridge\DataDir` and in `data-location.txt` beside the
  exe; the packaged app reads only the file at startup, and `--user-data-dir`
  overrides both.
- `apps/modelbridge-host/` owns the compact, single-purpose Windows background
  host (`ModelBridgeHost.exe`) that shares a GitHub Copilot subscription over
  Microsoft Dev Tunnels with Bearer API key authentication and no Electron or
  client/app configuration. It installs to `C:\MB\Host` by default and keeps
  portable data in `<host-folder>\data` (legacy `%APPDATA%\ModelBridgeHost`
  data is migrated), uses default gateway port `4323`, and shares
  host runtime helpers (`diagnostics`, `devtunnel-process`, `tunnel-watchdog`)
  via `@modelbridge/runtime/host`.
- `packages/runtime/` owns source/model contracts, routing, authenticated
  gateways, credential abstractions and Dev Tunnels provisioning. It must
  not import Electron or application source.
- Source-qualified model IDs are explicit routes, not aliases that may fall
  back to another account/provider. Local and shared listeners use separate
  keys; only explicitly shared sources may be exposed remotely.
- App-facing model lists (local `/v1/models`, Codex catalog, app integrations)
  come from `SourceService.pickerModels()`, which collapses each canonical
  model to one entry (pool unless pinned) and applies the persisted
  `state.modelPicker` overrides. The curation logic lives in
  `packages/runtime/src/sources/model-picker.ts`. Shared gateways and
  `?all=1` return the full list. Hidden and `-1m` IDs must stay routable.
- Preserve Git history, published releases and unrelated user data. Replacement
  of the old local products is approved only after the unified installer is
  ready; use their exact uninstallers, not broad directory deletion.

## Validation

- Use one root `bun install --frozen-lockfile`, with Bun 1.4.2.
- Run `bun run lint:all`, `bun run typecheck:all`, `bun run test` and
  `bun run build`; run affected tests first during iteration.
- Tests live in their owning workspace's `tests/`. Never use a bare `tests`
  filter spanning workspaces.
- Changed production logic must have at least 80% line coverage. Exercise
  streaming, exact routes, credentials, source-sharing boundaries, restart
  persistence and tunnel failure paths, not only successful discovery.
  `packages/runtime`'s `test` script runs with `--coverage`, and its
  `bunfig.toml` fails any runtime file under 80% lines or functions. The apps'
  Electron and UI code is covered by the native test step instead.
- Native desktop tests use isolated temporary profiles and synthetic local
  providers. Never launch automated tests against real user profiles, modify
  real harness settings, provision live tunnels or print credentials.
- Use the owning ESLint configuration for formatting (no semicolons, single
  quotes in TypeScript). Keep strict types and explicit validation/errors.

## Product scope and releases

- `0.1.19` (the latest stable release) is a development foundation, not a shipped universal product.
  Direct Copilot hosting and revision-safe Codex configuration are implemented
  with synthetic/native isolated checks. Do not claim real subscription,
  tunnel or two-machine acceptance before live verification. Additional harness
  setup and protocol adapters require real-tool acceptance beyond synthetic tests.
- Desktop and runtime are private workspaces of one product with matching
  versions, not independent installer products.
- Tags use `modelbridge-v<version>`, with explicit product/version approval,
  tested pushed source, installer/checksum and upgrade validation. The release
  workflow attaches assets after a maintainer publishes a release. Manual
  workflow runs only build candidate assets; they never publish a release.
- Never force-push, replace historical tags, delete release assets or uninstall
  old apps merely as part of source restructuring.
- Retain LICENSE and NOTICE attribution and provider permitted-use boundaries.
  A consumer subscription does not automatically grant third-party API access.

## Learnings

- The Dev Tunnels SDK's MIT license does not license redistribution of the
  proprietary Microsoft CLI. Do not bundle or auto-download it; retain the
  manual Microsoft instructions/recheck flow, gate hosting with offline
  `--help` validation, and allow client-only installation without the CLI.
  I can run the standalone bundle's prerequisite batch file separately to
  check for the CLI and explicitly approve an install via WinGet.
- A credential helper tested only after the desktop exits can pass while
  first-run concurrent retrieval fails. Test applying Codex settings while the
  app is still running. Credentials are deliberately plain JSON (owner decision:
  personal tool, encryption deferred); safeStorage could not be read by the
  concurrent helper and PowerShell DPAPI froze a client behind antivirus.
- Never run synchronous child processes (`spawnSync`, `execFileSync`) on the
  Electron main thread. Create the window first and log startup timing to the
  non-secret diagnostics file.
- electron-builder's default NSIS running-app check runs PowerShell/WMI with no
  timeout and hung a client installer at "Install". Keep the
  `customCheckAppRunning` override (nsProcess) in `installer/prerequisites.nsh`
  outside the `BUILD_UNINSTALLER` guard so both installer and uninstaller use it.
- NSIS `WordFind "+1}"` returns the whole input when no delimiter remains, so
  a PATH loop using it never ends if the user PATH lacks a trailing `;`. That
  froze the wizard on entering the prerequisite page on a client machine. Keep
  `MBSearchPathList`'s explicit last-entry/no-progress exit and its regression
  test.
- Updates run the old uninstaller, which empties the install folder, so the
  data folder must stay outside it. The registry entry is the durable record
  and the installer rewrites `data-location.txt` from it on every install.
  Codex config embeds the exe and data paths, so `pathsStale` must prompt a
  reapply after either moves.
- NSIS `GetOptions` cannot read an argument quoted as a whole
  (`"/DATADIR=C:\a b"`), which is how `CreateProcess` launchers pass paths
  with spaces. Normalize it to `/DATADIR="C:\a b"` first. In UI Automation,
  nsDialogs controls appear as Panes, so drive them by AutomationId and
  `WM_SETTEXT`, not ValuePattern.
- The in-app updater uses GitHub's release API (60 unauthenticated
  requests/hour) and installs only releases tagged `modelbridge-v<version>`
  with both `ModelBridge.Setup.<version>.exe` and its `.sha256` asset. Every
  release must publish both.
- Each provider encrypts reasoning and compactions for itself, and Codex
  replays `web_search_call` without `id`. Keep reasoning family-tagged
  (`reasoning-signature.ts`), keep `cross-model-history.ts` for native
  Responses input, and verify model switching live in both directions
  (search, reasoning, compaction) because mocks cannot verify signatures.
- Never put a total deadline (`AbortSignal.timeout`) on a streamed model
  request: large turns stream for minutes, and cutting them shows up in Codex
  as endless "Reconnecting…" retries. Use `withStreamTimeouts`
  (`sources/stream-timeouts.ts`), which limits time to response headers and silence
  between chunks only. Claude rejects any thinking block without a valid
  signature, so never replay unsigned reasoning to it.
- For Copilot's `token_based_billing`, I use reported AI credits, not missing
  model multipliers: `total_nano_aiu / 1e9` is credits and one credit is $0.01.
  I preserve legacy budgets' units, flag missing charge reports, and keep the
  account-wide quota separate from ModelBridge's recorded client usage.
- A live `devtunnel host` process does not prove that the tunnel is reachable:
  after sleep or a network change the relay can report 0 host connections while
  the process keeps running. `TunnelWatchdog` checks `hostConnections()` on
  events, confirms twice before restarting, and never restarts after a failed
  check. Keep periodic checks opt-in (the default is Off).
- Keep both the main ModelBridge desktop app and the standalone host free of
  enterprise IT/EDR triggers and admin dependencies: never use `-EncodedCommand`,
  `-WindowStyle Hidden`, `-ExecutionPolicy Bypass`, `wscript`/`cscript`/`.vbs`,
  `schtasks`, inline C# `Add-Type`, or sleep/Modern Standby overrides
  (`powerSaveBlocker`, `SetThreadExecutionState`). Let Windows sleep normally
  and rely on wake reconnects (`powerMonitor` / `PowerModeChanged` +
  `TunnelWatchdog`). Credit limits must remain soft (warn-only), never
  hard-blocking model requests.

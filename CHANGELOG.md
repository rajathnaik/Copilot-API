# Changelog

I record notable ModelBridge changes here, newest first. The
[README](README.md) describes how the current build works.

## 0.1.19: Curated and per-app model pickers, router presets, and larger requests

- **One entry per model, not one per host.** With two hosts serving 30 models
  each, my apps used to see about 90 entries (each host plus the pool). The
  local gateway now lists each model once, routed through the pool, just like
  the VS Code model picker. `?all=1` on `/v1/models` or `/v1/codex/models`
  still returns the full source-qualified list, and every hidden or
  host-qualified ID stays routable, so existing configs keep working.
- **Model picker on the Models tab.** I choose which models my apps show. The
  initial selection follows Copilot's own picker (`model_picker_enabled`), and
  newly discovered models get a "New" badge. Per model I can opt into the
  extended-context entry (256k + 1M), set a default reasoning effort, and pin
  it to a specific host when I have more than one. "Copilot defaults" resets
  everything.
- **Apps stay in sync automatically.** When the picker or host catalog
  changes, ModelBridge rewrites only the Codex model catalog file and
  re-applies the already configured app integrations (Hermes, OpenCode,
  OpenClaw, DeepSeek, and Claude Code / VS Code when their installation is
  discovered). It logs and skips any app it cannot update safely.
- **Hermes per-model context and native APIs.** Hermes now gets
  `providers.<id>.models` as a dictionary with each model's `context_length`,
  so `/model` switches mid-chat with the right window. Because Hermes fixes the
  transport per provider entry, I write one ModelBridge provider per native
  API: `modelbridge-messages` (Anthropic Messages, for Claude),
  `modelbridge-responses` (Responses, for GPT) and `modelbridge` (Chat
  Completions, for everything else). Each model goes to its best native API,
  which keeps thinking and tool calls intact, and `/model` still switches across
  all of them. Each provider discovers only its own models from ModelBridge,
  so newly selected models appear without copying the whole catalog into all
  three lists. I keep per-model context limits in Hermes's supported metadata
  map. ModelBridge uses Hermes's `config set` and `config check` commands for
  the model selection; if Hermes rejects the config, I restore the previous
  ModelBridge settings and show a "Needs Hermes update" status. Existing Chat
  Completions-only setups are moved over automatically on the next sync.
- **Standalone Host shared-model checklist.** The Standalone Host keeps
  "Share all models, including newly discovered ones" on by default. When I
  turn it off, I tick exactly which Copilot models my clients can see, and
  that selection now survives restarts and model refreshes.
- **CLI.** `models picker`, `models picker reset`, `models show <ids>`,
  `models hide <ids>`, `models extended <id> on|off`,
  `models effort <id> <effort|default>`, and `models pin <id> <source-id|auto>`.
- **Larger requests.** Both the local and shared gateways now accept requests
  up to 32 MiB (was 8 MiB), so long 1M-context turns with screenshots still
  fit; the key is checked before the body is read. An oversized request now
  gets an error in the app's own format that says how to recover, instead of
  a plain-text "Payload Too Large". The host and client both need this build.
- **Sharing survives a busy port.** If another program holds the desktop's
  sharing port 4322 (or a Windows reserved port range covers it), sharing now
  starts on a free port instead of failing, and the log says the tunnel URL
  changed so I know to update my clients. The Standalone Host already moved to
  a free port, but it did so on any error and without saying so; now it moves
  only when the port is busy or reserved, and logs it. The local gateway on
  4321 still fails loudly, because my apps are configured with that port.
- **Router presets: Frontier Lite and Budget Max.** My apps now also see two
  virtual models, `router/frontier-lite` (quality first) and
  `router/budget-max` (cost first). The local gateway picks a concrete model
  and reasoning effort per conversation from the request alone: no extra model
  call and no transcript replay. See "Router presets" in the README.
- **Per-app model lists and context limits.** Each app can list only the
  models and routers I pick for it, with its own context limit, from
  "Per-app models" on the Models tab or `models app` and `models app-context`
  on the CLI. Apps that discover models live, such as Hermes, see the same
  narrowed list from the gateway.
- **Which host and model answered.** Recent requests on the Dashboard now also
  show the router route that picked the model, next to the host and app.

## 0.1.18: Reliable multi-host switching, fast failover, and legacy host upgrade cleanup

- **Fast multi-host failover and unhealthy-host cooldown.** When a fallback host
  is available in the pool, the gateway now uses a 20-second header deadline
  instead of waiting 5 minutes so Codex, Claude Code, Hermes, VS Code, and
  other apps fail over before hitting their own client timeouts. Failed or
  rate-limited hosts enter a 60-second cooldown (cleared immediately on manual
  refresh, edit, enable, or reorder) so subsequent turns go straight to healthy
  hosts.
- **Seamless host switching for existing app configs.** When I uncheck/disable
  or remove a host in a multi-host setup, apps whose configs still point at
  that host's UUID automatically route to active enabled hosts serving the same
  canonical model in priority order instead of failing with HTTP 404.
- **Auto-refresh on stale remote host UUIDs and cross-host session continuity.**
  If a remote host rotates its internal source UUID (such as after a fresh
  reinstall), the gateway auto-refreshes its catalog on HTTP 404 and retries
  with the updated model ID. Mid-conversation failovers now recover from Claude
  thinking-signature rejections (`/v1/messages`) and mid-tool-loop Responses
  encrypted-reasoning rejections (`/v1/responses`) on both host and client.
- **Cleaner standalone host upgrades from `%APPDATA%\ModelBridgeHost`.**
  `Install-ModelBridgeHost.bat` now stops any legacy host running from
  `%APPDATA%\ModelBridgeHost`, skips copying stale `instance.json` /
  `supervisor.json` lock files into `<install-folder>\data`, and refreshes an
  existing Start with Windows shortcut automatically.

## 0.1.17: Custom `C:\MB` install paths and portable Standalone Host data

- **Desktop installer defaults moved out of `AppData` to `C:\MB`.** Fresh
  Windows installs of ModelBridge now default to `C:\MB\ModelBridge` for the
  application and `C:\MB\Data` for settings, credentials, logs, and usage
  history (still customizable in the wizard and via `/D=` / `/DATADIR=`, while
  existing installations and legacy `%APPDATA%\ModelBridge` profiles upgrade in
  place without losing data).
- **Standalone ModelBridge Host is now fully portable.** Both the standalone
  Node bundle (`ModelBridgeHost-bundle.0.1.17.zip`) and `ModelBridgeHost.exe`
  store state, credentials, logs, usage, and the Edge `--app` UI profile inside
  `<host-folder>\data` next to the host files—nothing is written to `AppData`.
- **Added `Install-ModelBridgeHost.bat` inside the standalone bundle.** I
  included a plain, no-admin Windows batch installer that defaults to
  `C:\MB\Host` (customizable), verifies folder writability, stops any running
  host in the destination before upgrading, optionally migrates existing
  `%APPDATA%\ModelBridgeHost` data into `<install-folder>\data`, and is kept
  updated automatically by the built-in self-updater.

## 0.1.16: Standalone Host fixes, self-updater, and multi-host priority pool

- **Fixed Start with Windows crash in ModelBridge Host.** I replaced the
  `reg.exe` startup call with a pure-Node Windows `.lnk` writer targeting the
  per-user Startup folder (`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\ModelBridgeHost.lnk`)
  and detached the Edge status window so corporate EDR never kills the host
  when toggling auto-start.
- **Fixed frozen system tray right-click menu in ModelBridge Host.** I replaced
  the blocking `[Console]::In.ReadLineAsync()` call in the WinForms tray helper
  with a stream reader over `OpenStandardInput()` so the tray context menu
  (**Open ModelBridge Host**, **Start/Stop Sharing**, **Check for Updates**,
  **Quit Host**) opens immediately on right-click and shows toast notifications.
- **Added Check for Updates and one-click verified bundle self-update.** Both
  the ModelBridge Host UI and tray menu can now check GitHub Releases for newer
  versions, verify the `.sha256` checksum, extract the standalone bundle ZIP in
  pure Node, atomically swap the bundle files, and restart the host.
- **Added multi-host enable checkboxes, priority ordering, and automatic pooled
  failover.** In ModelBridge, I can now check or uncheck individual hosts to
  pause them without deleting their keys, reorder hosts (`#1 → #2 → #3`) with
  priority buttons, and select **Host Pool (Priority)** models (`pool/<model>`)
  in Codex, Claude Code, VS Code, or Apps so requests automatically fail over
  across enabled hosts on offline/timeout/429/5xx errors.

## 0.1.15: Bundled prerequisite setup

I included the Windows prerequisite batch file in the standalone host ZIP.
It checks for Node.js 22+ and the Microsoft Dev Tunnels CLI on `PATH` and
asks before using WinGet to install anything missing. The host does not
install these tools automatically or redistribute either installer.

## 0.1.14: Lightweight standalone host bundle & IT/EDR hygiene

- **Standalone ~350 KB Node.js host bundle + background supervisor (`ModelBridgeHost-bundle.0.1.14.zip`).**
  I added `bun run build:host:bundle` to build a self-contained drop-in folder
  (`modelbridge-host.mjs`, `host-launcher.mjs`, `Start-ModelBridgeHost.cmd`, and
  `README.txt`) that runs directly on signed Node.js 22+ (or Bun) with no
  Electron, no unsigned EXE, no admin rights, and automatic crash-restart
  supervision (`start`, `stop`, `restart`, `status`, `ui`, `autostart on|off`).
- **Enterprise IT/EDR hygiene across both desktop and host.** Removed
  `-WindowStyle Hidden -EncodedCommand` from the ModelBridge Host Windows tray
  helper in favor of plain, readable PowerShell args with `windowsHide: true`,
  kept Windows sleep/Modern Standby untouched (relying on wake reconnects), kept
  credit limits strictly soft (warn-only), and added an architecture test guard
  across all production code so EDR-triggering patterns cannot regress.

## 0.1.13: Context-size variants across all apps

- **Shared 256k and full-context (`-1m` / `-512k`) model variants across all
  protocols.** High-context models (`>= 512k`) now expand into paired `256k`
  and full-context variants across `/v1/responses`, `/v1/messages`, and
  `/v1/chat/completions`, plus Claude Code's trailing `[1m]` suffix, while
  keeping `/v1/models` canonical and preserving source-sharing boundaries.
- **Claude Code, VS Code, and all configured apps aligned with Codex.** Claude
  Code setup now writes a top-level `modelPicker` with `(256k)` and full-context
  choices, routes `>= 1M` models with `[1m]`, and sets
  `CLAUDE_CODE_MAX_CONTEXT_TOKENS` for compact routes while preserving clean
  upgrades from `0.1.12`. VS Code `chatLanguageModels.json`, Hermes, OpenClaw,
  OpenCode, and DeepSeek all expose matching `(256k)` and full-context variants.
- **Apps and Codex UI pickers updated.** Setup default-model selectors and
  connection-details model ID lists now surface expanded context variants while
  keeping manual probes and model sweeps on canonical base models.

## 0.1.12: Claude Code & VS Code discovery and setup

- **Claude Code auto-discovery and credential-helper setup.** Discovers native
  and npm Claude Code installations (including refreshed Windows PATH checks),
  supports manual executable selection, and configures `~/.claude/settings.json`
  with the desktop `apiKeyHelper`, explicit Opus/Sonnet/Haiku/Fable model pins,
  stale-path/model checks, and restore that preserves unrelated settings. Native
  Messages routes retain Claude beta/version headers across remote hops without
  forwarding client credentials. See [Claude Code setup and tool availability](CLAUDE-CODE.md).
- **VS Code (Stable & Insiders) discovery and BYOK chat model setup.** Discovers
  Microsoft VS Code installations while rejecting forks such as Cursor, supports
  manual executable selection, and configures `chatLanguageModels.json` using
  `vendor: "customendpoint"` with `x-api-key` and `x-modelbridge-app: vscode`
  request headers for usage attribution. Routes each model to its best native
  API (`/v1/responses` with `statefulResponses: false`, `/v1/messages`, or
  `/v1/chat/completions`) while preserving other BYOK providers, comments, and
  `settings.json`. See [VS Code setup](VS-CODE.md).
- **Responses encrypted reasoning replay fix.** Strips client-reassigned
  reasoning item IDs (such as VS Code's `rs_byok_*`) when replaying encrypted
  reasoning items on `/v1/responses` so multi-turn GPT tool loops succeed.

## 0.1.11: Codex deferred tool search & 256k / full-context variants

- **Deferred MCP tool loading (`supports_search_tool: true`).** ModelBridge's
  Codex catalog now advertises `supports_search_tool: true` for tool-capable
  models and translates client-side `tool_search` and `defer_loading` across all
  three upstream Copilot protocols (Anthropic Messages, Chat Completions, and
  native Responses). Codex can now lazy-load MCP/app tool schemas on demand
  instead of eagerly injecting every connected app's schema on Turn 1.
- **Paired `256k` default and full-context (`-1m` / `-512k`) Codex picker
  variants.** For high-context models (`>= 512k`), `/v1/codex/models` now emits
  a `256k` default entry (triggering Codex auto-compaction well before gateway
  timeouts) alongside an explicit full-context variant (`<model>-1m` or
  `<model>-512k`). Selecting the full-context variant strips the suffix
  transparently during routing while preserving all source-sharing and
  selected-model boundaries.

## 0.1.10: ModelBridge Host & SSE keepalive stability

- **Compact ModelBridge Host (`ModelBridgeHost.exe`).** I added a standalone
  tray-first host app (`apps/modelbridge-host`) dedicated to sharing a GitHub
  Copilot subscription over Microsoft Dev Tunnels—no Electron/Chromium, no
  client app configuration, isolated state (`%APPDATA%\ModelBridgeHost`), and
  port `4323` by default.
- **SSE keepalives for long thinking pauses.** The gateway now injects
  frame-boundary-safe `: keepalive` SSE comments every 15 seconds on quiet
  streams and sends `Cache-Control: no-cache` and `X-Accel-Buffering: no`,
  preventing Microsoft Dev Tunnels' ~100s idle timeout from dropping long
  `claude-opus-5.5` and `gemini-4-neon` turns mid-stream.
- **No 5-minute HTTP cutoff & accurate abort telemetry.** Both the ModelBridge
  desktop gateway and ModelBridge Host now set `server.requestTimeout = 0` so
  long agent turns are not cut off locally after 5 minutes, and mid-stream
  client disconnects are recorded as `cancelled` instead of `failed`.

## 0.1.9: one-click model refresh and stale app detection

- **One-click refresh across all sources.** The **Models** tab now has a
  **Refresh models** button (and the CLI adds `modelbridge models refresh`) that
  re-discovers every source and summarizes how many models were added or
  removed. Each source card also uses **Refresh models** consistently.
- **Client-triggered host refresh.** Refreshing a remote ModelBridge host sends
  `x-modelbridge-refresh: 1` so the host refreshes its shared upstream sources
  (rate-limited by a 60-second cooldown, falling back to cached models if
  upstream is momentarily unreachable) before returning `/v1/models`.
- **Stale model-list detection for all configured apps.** OpenCode, DeepSeek
  Harness (Web & Desktop), OpenClaw, Hermes, and Claude Code now show a
  **Models out of date** badge, added/removed counts, and a direct
  **Preview \<App\> update** button whenever available models change after setup.

## 0.1.8: OpenCode, DeepSeek Harness, CLI and Settings restore

- **OpenCode 2.x setup.** In **Apps**, I can preview, apply, and restore a
  `modelbridge` provider in `opencode.jsonc` or `opencode.json` while keeping
  JSONC comments, other providers, and native sign-ins intact.
- **DeepSeek Harness setup (Web & Desktop).** In **Apps**, I can configure
  either the Web (`dsh web`) or Desktop profile's `cordis.patch.yml` and
  `.credentials.yaml` with source-qualified Chat Completions models and
  preview/restore support.
- **ModelBridge CLI (`modelbridge`).** The desktop app now ships a CLI backed
  by a separate local control channel and `bin\modelbridge.cmd` registered on
  my user `PATH` by the Windows installer, supporting headless `start`/`serve`,
  `status`, `models`, `sources`, `apps`, `request`, and `stop`.
- **Restore app settings UI.** Under **Settings → Restore app settings**, I
  can preview and restore backups for any configured app even when no models
  are loaded or the host is offline.
- **Updater, installer, and CI release hardening.** The in-app updater now
  verifies exact `rajathnaik/Copilot-API` release and asset URLs, the Windows
  installer refuses to overwrite an install folder owned by a different app ID,
  and the new **ModelBridge Windows Release** workflow builds, smoke-tests,
  checksums, and attaches Windows release assets automatically.

## 0.1.7: tunnel reconnect and clearer connection errors

- **Dropped tunnels recover.** After sleep or a network change, the
  `devtunnel host` process could stay alive while the relay had **0 host
  connections**, so clients timed out. I now check the relay's host connection
  count (`devtunnel show`, a single management call that sends no traffic through
  the tunnel) when the PC wakes, when a local network adapter changes, and when
  the tunnel prints a connection warning. I confirm a missing host
  a second time before restarting sharing on the same URL. I back off retries
  (1, 2, 5, then 10 minutes), and I never restart the tunnel because a check
  itself failed.
- **No polling by default.** In **Settings → Tunnel reconnect**, I can turn
  automatic reconnect off or add a backstop check every 15, 30 or 60 minutes
  (Off by default). **Check tunnel now** on the host checks immediately and
  reconnects if needed, even when automatic reconnect is off.
- **Clearer client errors.** Discovery and request failures now name the
  cause, for example a timeout, DNS failure, refused connection, TLS failure or
  redirect, instead of a generic "check the endpoint". The diagnostics log
  records the full error cause chain.

## 0.1.6: credit-aware usage and client budgets

- **Copilot quota.** For token-based billing, I show GitHub's AI-credit
  allowance and consumption instead of calling them premium requests. I fetch
  fresh quota data when opening the dashboard, every minute while it is open,
  and when I select **Refresh quota**.
- **Token monitoring.** I refresh recorded token counts and the daily graph
  every five seconds after upstream requests finish. I can also select
  **Refresh usage**. Partial Messages usage updates retain cached input counts.
- **Client budgets.** I can set warn-only monthly AI-credit limits per client
  and per model. Missing credit reports are flagged as incomplete; requests
  are not blocked. Existing premium-request limits retain their original units
  until I explicitly change them.

## 0.1.5: longer turns and steadier model switches

- **Long turns.** A hard 120-second limit previously cut off the entire
  response, even while it was streaming. I now allow 120 seconds for Copilot
  response headers, then up to 5 minutes of silence between chunks. The client
  allows 5 minutes for its host to start and 5½ minutes of silence. Active
  streams can continue beyond those limits.
- **Thinking signatures.** Claude rejects unsigned or invalid thinking blocks.
  I no longer replay unsigned reasoning to Claude, and if it rejects a
  signature, I retry once without replayed thinking. Other chat models retain
  their unsigned reasoning text.
- **Missing tool-call IDs.** I reconnect a call and its output when their
  relationship is unambiguous and keep an orphaned ID-less output as context.
  When multiple calls cannot be matched safely, I return an explicit error
  instead of guessing which output belongs to which call.

## 0.1.4: switch providers mid-conversation

In Codex and any other Responses client, I can now switch between GPT and
Claude models in the same conversation, in either direction and as often as
I like. Before this, the switch failed with `web_search_call.id is required`,
"Invalid `signature` in `thinking` block", "encrypted content could not be
verified" or a compaction error. Each provider encrypts its hidden reasoning
and compactions so that only that provider can read them, and GPT and Claude
format tool and search IDs differently. ModelBridge now handles that:

- **Reasoning.** Reasoning translated from Claude carries a ModelBridge tag
  naming its model family. Each model receives only reasoning it can verify,
  and the other model's hidden reasoning is dropped (as VS Code does). The
  visible messages, tool calls, tool results and summaries are always kept.
- **Web searches.** Search steps replay with or without their IDs, and IDs are
  converted to a form the other provider accepts. GPT's own searches keep their
  page contents on OpenAI's side, so Claude sees each search's query or opened
  page and any cited sources, plus GPT's answer, but not the raw pages.
- **Compactions.** A Claude compaction reaches GPT as its plain-text summary.
  A GPT compaction is opaque, so before Claude continues from it, ModelBridge
  asks the web-search helper GPT model for the same handoff summary in plain
  text (one extra non-premium request, cached for later turns).
- Older conversations whose reasoning was recorded before the tag existed
  are handled too: if GPT rejects earlier-turn reasoning it cannot verify,
  ModelBridge retries once without it.

## 0.1.3: choose your folders, update in the app

- **Install folder.** The installer now asks where to install ModelBridge.
  The default is still `%LOCALAPPDATA%\Programs\ModelBridge`, which needs no
  administrator rights. Any folder you can write to works, for example
  `D:\Apps\ModelBridge`.
- **Data folder.** The next page asks where ModelBridge keeps its settings,
  sign-ins, access keys, hosts, usage history and logs. The default is still
  `%APPDATA%\ModelBridge`. If you pick another folder, the installer copies
  your existing data there and keeps the original folder. The data folder
  must be outside the install folder, because updates replace everything
  inside it. Keys are stored unencrypted, so choose a folder only you can open.
  The choice is saved in `HKCU\Software\ModelBridge` (`DataDir`) and in
  `data-location.txt` next to `ModelBridge.exe`, so updates keep using it.
  Silent installs accept `/D=<install folder>` and `/DATADIR=<data folder>`.
- **Move the data folder later.** Settings → Data folder → "Move data
  folder…" copies your data to an empty folder and restarts ModelBridge there.
  If Codex was set up, Apps then offers to point Codex at the new folder.
- **Updates.** ModelBridge checks GitHub for newer releases, including
  pre-releases, shortly after it starts and every six hours. "Update to X" in
  the header or in Settings downloads the installer, verifies its SHA-256
  checksum, closes ModelBridge, installs silently and reopens it. Updates keep
  your folders. This works from 0.1.3 onward; install 0.1.3 itself manually.
- The installer's "Recheck" button for the Dev Tunnels CLI is now fully
  visible, inside its own group with the CLI status.

## 0.1.2: every harness, not just Codex

Any tool that speaks the OpenAI Chat Completions or Anthropic Messages API can
now use every shared model with only the tunnel URL and access key. Before
this, those requests failed with HTTP 422 ("Cross-protocol adapters are not
enabled") unless Copilot happened to serve the model on that endpoint.

- **Chat Completions** (`/v1/chat/completions`) works for every model, which
  covers Hermes, Cline and other OpenAI-compatible tools. Claude, Gemini and
  other models that Copilot serves on Chat Completions are forwarded directly.
  GPT and other Responses-only models are translated: the request becomes a
  Responses request and the reply, including streamed tool calls and usage, is
  translated back. Reasoning summaries arrive as `reasoning_content`.
  Reasoning models ignore `temperature` and `top_p`, which Copilot rejects.
- **Anthropic Messages** (`/v1/messages`) works for every model, which covers
  Claude Code. Claude models go directly to Copilot's Messages endpoint. Other
  models are translated, and their reasoning is carried in the thinking-block
  signature so the next turn can continue it. The gateway also accepts the key
  in `x-api-key` and answers `/v1/messages/count_tokens` with an estimate.
- Claude tool schemas with a top-level `anyOf`, `oneOf` or `allOf` are
  flattened before they reach Copilot, which fixes "input_schema does not
  support oneOf, allOf, or anyOf at the top level".
- `/v1/models` lists the protocols each model serves in
  `modelbridge.protocols`. Clients forward those requests to the host
  unchanged; with an older host, the client translates them itself.
- Usage, premium-request counting and per-client limits apply to every
  protocol.

Example settings (the host needs this build; clients use their tunnel URL):

```yaml
# Hermes: ~/.hermes/config.yaml
providers:
  modelbridge:
    api: https://<tunnel-host>/v1
    key_env: MODELBRIDGE_API_KEY
    default_model: <source-id>/gpt-6.1-sol
```

```powershell
# Claude Code
$env:ANTHROPIC_BASE_URL = 'https://<tunnel-host>'
$env:ANTHROPIC_AUTH_TOKEN = '<access key>'
$env:ANTHROPIC_MODEL = '<source-id>/claude-sonnet-5.5'
```

Model IDs are the source-qualified IDs from `/v1/models`. On the host
machine itself, use `http://127.0.0.1:4321` with the local access key.

For Nod by n8n, select **Settings > Models > Add connection > OpenAI-compatible**
and enter `https://<tunnel-host>/v1` with the host's remote access key. Select a
tool-capable model with at least 64K context. The **host serving the tunnel**
must run 0.1.2 or newer: older hosts can list a model successfully but reject
its Chat Completions requests with HTTP 422 ("Cross-protocol adapters are not
enabled"). After updating, enable remote access again and reload the models
in Nod. This fixes the protocol mismatch; a full Nod automation run remains
a separate end-to-end acceptance check.

## 0.1.1

- **No more duplicated replies in the Codex desktop app.** Copilot gives a
  streamed reply a new encrypted id in every event, so Codex showed each message
  twice (once while streaming and once when it finished). The gateway now keeps
  the first id for every event of an item. Updating the host is enough; clients
  benefit without changes.

## 0.1.0

0.1.0 is the first ModelBridge release. It includes everything in this README,
including the changes from the earlier development builds listed below.

- **Manage hosts on clients.** The client **Connect** tab is now **Hosts**. Each
  connected host has a card with its URL, model count, connection status and
  last check, plus **Check connection**, **Edit** and **Remove…**.
- **Edit keeps Codex working.** Rename a host or change its URL or access key in
  place. A new URL or key is verified with the host before it is saved, and the
  connection keeps its identity, so Codex's `model = "<source>/<model>"` route
  stays valid.
- **No more duplicate hosts.** Adding a host URL that is already connected
  reconnects that host (new key, refreshed models) instead of adding a second
  copy. Existing duplicates are flagged with a **Duplicate** badge; keep the one
  marked **Used by Codex** and remove the other.
- **Safe removal.** **Remove…** asks for confirmation, deletes the saved key and
  warns when Codex currently uses a model from that host.
- **Codex model list check.** The Codex tab notes when ModelBridge's models no
  longer match the applied Codex model list (offering **Preview Codex update**)
  or when Codex's default model is no longer available.

## Introduced in development build dev.7

These changes are included in 0.1.0.

- **Claude tool-schema fix.** Anthropic models rejected Codex tools whose input
  schema uses `oneOf`, `anyOf` or `allOf` at the top level
  (`input_schema does not support oneOf, allOf, or anyOf at the top level`).
  ModelBridge now flattens such schemas into a single object schema (merging
  properties and noting the alternatives in the description) before forwarding
  them to Messages and chat-only models.
- **One source per Copilot account.** Signing in to Copilot again with the same
  GitHub account now renews the existing source instead of adding a second one,
  keeping its label, sharing and web-search choices. On startup, existing
  duplicate sources for the same account are merged automatically, so the model
  list no longer shows every model twice.
- **Prompts and follow-ups.** Each request is tagged as a **Prompt** (you sent
  it) or a **Follow-up** (the agent continued after tool output), together with
  the Copilot premium requests it used, based on each model's billing
  multiplier. Only prompts use premium requests; follow-ups and web searches do
  not. The dashboard shows both counts, which makes it possible to tell real
  duplicate requests from normal agent continuations.
- **Named client machines.** Each client reports a name (by default its computer
  name; change it under **Settings → Client machine name**). The name is
  informational only; it is not secret and grants no access.
- **Clients and premium-request limits (hosts).** **Client machines this
  month** lists each client's last activity, requests and premium requests.
  Under **Client usage limits** I can set a default monthly limit per
  client, per-client overrides (or exempt a client) and per-model limits. Limits
  only warn: clients near (80%) or over a limit are flagged, but requests are
  never blocked.
- **Tokens-per-day line chart** with token and date axes, switchable between
  **Total**, **By model** and, on hosts, **By client**.
- **Host setup** has a dedicated **Choose the models clients can use** step with
  the full model-access controls.
- The **Web search helper** (formerly Web search model) is now labelled as what
  it is: the GPT model that runs web searches for Claude and other non-GPT
  models. It is not a default model.

## Introduced in development build dev.6

These changes are included in 0.1.0.

- Copilot discovery and inference now advertise the original Gateway's
  `vscode/1.139.1` compatibility version instead of the unsupported `1.109.0`.
  This addresses the reported HTTP 466 requirement for `1.109.2+`. The value
  belongs to ModelBridge's outgoing requests: updating locally installed VS Code
  does not change it. Live subscription inference still requires verification.
- **Models** (formerly Sources & models) lets you share all models or only
  selected models from each source. Expand **Model access** to choose a mode,
  select all current models, clear the selection, filter, or toggle individual
  models. The Host setup tab shows the shared-model count and links to these
  controls.

The policy applies to **all clients using the existing host key**. It restricts
both model catalogs and direct inference routes, so knowing a hidden model's ID
does not grant access. Local host tools retain access to every discovered model.
Changes affect new requests immediately; they do not cancel requests already
forwarded upstream. A client's cached catalog or Codex configuration may still
show a revoked model, but the host rejects its requests until access is restored
or another allowed model is chosen.

**All models** includes future discoveries automatically. **Only selected
models** retains the selection across restarts and refreshes; newly discovered
models remain private. An empty selection shares no models from that source.
Pausing **Share remotely** preserves the selection. Existing profiles without a
selection retain their previous all-model behavior. Each source's summary and
the model table show the effective remote access.

# VS Code setup

In ModelBridge's Apps tab, select VS Code. ModelBridge discovers Microsoft
Visual Studio Code (Stable and Insiders) in standard Windows, macOS and Linux
install folders and on PATH (including refreshed Windows user and machine PATH
values). If discovery misses a custom or portable installation, select
`Code.exe` or `Code - Insiders.exe` manually.

Discovery reads `product.json` (handling both modern commit-versioned Windows
install folders and classic layouts) so forks like Cursor or VSCodium are
rejected even if they register `code.cmd` on PATH, then runs a bounded
asynchronous `--version` check using `ELECTRON_RUN_AS_NODE=1` without launching
a VS Code window.

The CLI exposes the same setup:

```powershell
modelbridge vscode discover
modelbridge vscode select "C:\Users\you\AppData\Local\Programs\Microsoft VS Code\Code.exe"
modelbridge apps setup vscode --model "<source>/<model>"
modelbridge apps setup vscode --model "<source>/<model>" --apply --yes
modelbridge apps restore vscode --apply --yes
```

## Settings And Routing

Setup edits only the `ModelBridge` (`vendor: "customendpoint"`) provider entry
in VS Code's `chatLanguageModels.json` (`%APPDATA%\Code\User\chatLanguageModels.json`
for Stable, `%APPDATA%\Code - Insiders\User\chatLanguageModels.json` for Insiders,
portable `data/user-data/User/chatLanguageModels.json`, or `VSCODE_USER_DATA_DIR`).
Other BYOK providers, JSONC comments and `settings.json` stay untouched.
Restore removes only the ModelBridge provider entry (or deletes the file if
ModelBridge created it and nothing else was added) and does not require VS Code
to remain installed.

Each available ModelBridge model is added with its exact source-qualified ID
and routed to its best native API. Just like Codex, models advertising a 512k+
context window are exposed as both a compact `(256k)` entry and a full-context
variant (`-1m`, `-512k`, etc.) so you can switch context sizes directly in VS
Code Chat's model picker:

- Native Responses models use `/v1/responses` with `apiType: "responses"` and
  `statefulResponses: false` so stateless gateway requests do not fail on
  server-side `previous_response_id` chains. VS Code renames replayed
  reasoning items (`rs_byok_*`), so the gateway forwards encrypted reasoning
  without its client-side ID; otherwise the second request of a GPT tool loop
  fails with "Encrypted content item_id did not match the target item id".
- Native Anthropic Messages models use `/v1/messages` with `apiType: "messages"`.
- Chat Completions models use `/v1/chat/completions` with
  `apiType: "chat-completions"`.

Every model entry sets
`requestHeaders: { "x-api-key": "<local key>", "x-modelbridge-app": "vscode" }`.
The ModelBridge entry deliberately has no `apiKey`: VS Code treats that field
as a `${input:chat.lm.secret.*}` reference into its private secret storage, so
a plain key there resolves to nothing. When a custom endpoint model has its own
`x-api-key` header, VS Code sends that header and skips its own
`Authorization` header. ModelBridge accepts `x-api-key` on Responses, Messages
and Chat Completions. The key only works on `127.0.0.1`.

Each model also gets positive bounded `contextWindow` / `maxInputTokens` /
`maxOutputTokens` limits (defaulting to `128000` context and `16384` output
when unknown), `toolCalling`, `vision`, and reasoning effort metadata when
advertised.

The chosen model is placed first in the ModelBridge list. Open VS Code Chat and
pick the model from the model picker. Gateway port changes or added/removed
models trigger an update badge in ModelBridge so you can preview and refresh
`chatLanguageModels.json`.

## Capabilities And Limits

| Capability | Through a custom ModelBridge endpoint |
| --- | --- |
| VS Code Chat, Agent mode, file/terminal tools and MCP servers | Supported when the selected model has `toolCalling: true` and VS Code permissions allow them. |
| Copilot Chat harness BYOK support | Enabled by default in current VS Code (`chat.agentHost.byokModels.enabled`). Older VS Code builds may require enabling that setting in `settings.json`. |
| Claude Code harness inside VS Code | Reads `~/.claude/settings.json`; configure it via ModelBridge's Claude Code setup. |
| Inline completions (ghost text), semantic search and embeddings | Still require GitHub Copilot; BYOK custom endpoints do not replace them. |
| Utility models when signed out of GitHub | Optionally configure `chat.utilityModel` / `chat.utilitySmallModel` in VS Code `settings.json`. |

Version-only discovery and synthetic tests do not prove live VS Code Chat
acceptance. After applying, open VS Code Chat, select a ModelBridge model, and
verify a live turn and tool call.

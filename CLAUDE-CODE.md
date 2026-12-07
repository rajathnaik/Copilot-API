# Claude Code setup

In ModelBridge's Apps tab, select Claude Code. ModelBridge checks native
installations in `~/.local/bin` and PATH (including refreshed Windows user
and machine PATH values), plus npm installations on PATH, in
the configured npm prefix and in `%APPDATA%/npm`. If discovery misses your
installation, select `claude.exe` or npm's `@anthropic-ai/claude-code/cli.js`.
An npm installation needs Node.js on PATH. Discovery runs asynchronous,
bounded `--version` checks; it does not install Claude Code or start a session.

The CLI exposes the same setup:

```powershell
modelbridge claude discover
modelbridge claude select "C:\Tools\claude.exe"
modelbridge apps setup claude-code --model "<source>/<claude-model>"
modelbridge apps setup claude-code --model "<source>/<claude-model>" --apply --yes
modelbridge apps restore claude-code --apply --yes
```

## Settings And Credentials

Setup edits only the previewed values in `~/.claude/settings.json`, or
`CLAUDE_CONFIG_DIR/settings.json`. Permissions, hooks, MCP definitions and
saved sign-ins are not changed. Restore preserves unrelated later edits.
Settings changes made after preview are not overwritten.

The desktop writes a top-level `apiKeyHelper` command using its actual
executable and data folder, rather than embedding the local key. It tests that
command through the same system shell Claude Code uses while ModelBridge is
still running. Helper failure prevents configuration writes. Windows paths
containing quotes, `%` or `!` are rejected instead of generating an unsafe
command. Spaces are supported.

Setup sets the gateway origin without `/v1`, pins the default and
Opus/Sonnet/Haiku/Fable aliases to explicit routes on the selected source, and
disables competing authentication and cloud-provider environment values in
the settings file. It also populates `modelPicker` (`replaceBuiltInOptions: true`)
with every available ModelBridge model for `/model`. Just like Codex, models
advertising 512k+ context appear as both a compact `(256k)` route and a
full-context variant (`-1m`, `-512k`, etc.). Models with a 1M+ window append
`[1m]` so Claude Code enables 1M context on those choices, while compact routes
use `CLAUDE_CODE_MAX_CONTEXT_TOKENS` (256,000 for split models, or conservative
200,000/8,192 bounds when limits are unknown). If a family is missing, its alias
uses the selected model with a preview warning and never silently switches accounts.

Moved executable/data paths, gateway changes and stale model aliases prompt
an update. Apply rechecks the installation, helper and model selection.
Restore does not require Claude Code to remain installed.

Claude Code caches helper output for five minutes by default; its
`CLAUDE_CODE_API_KEY_HELPER_TTL_MS` setting remains user-controlled. Current
Claude Code gives settings-file `env` values precedence over shell exports.
Project, managed, CLI and host-managed settings can still affect effective
configuration. Restart Claude Code and check `/status`, then test a real turn
and a subagent. Version-only discovery and synthetic tests do not prove live
Claude Code/provider acceptance.

This config targets the native local harness. WSL and SSH require separate
configuration and reachable gateway/helper paths. The loopback-only local
credential must not be sent to a remote address.

## Tool Availability

| Capability | Through a custom ModelBridge endpoint |
| --- | --- |
| Local file, shell and ordinary tool calls | Available when the chosen model supports tool calls and Claude Code permissions allow them. |
| Skills, hooks, subagents and separately configured MCP servers | Run in the harness; they do not require a first-party inference URL. Subagents must use an available pinned/inherited model. |
| Browser automation via a separate MCP server | Possible when that server is installed and approved, and the model supports its tools. Not automatically configured by ModelBridge. |
| Anthropic's built-in Claude in Chrome | Requires an eligible direct Anthropic plan and `/login`; API-key/helper authentication keeps it off. Not unlocked by a gateway. Not supported in WSL. |
| Anthropic's built-in CLI computer use | Requires eligible claude.ai authentication and an interactive macOS session. It is not a native Windows CLI feature. |
| Desktop automation via a separate MCP server | Possible with a suitable independently installed server, image-capable/tool-capable model and OS permissions. Not equivalent to the built-in integration. |
| MCP tool search, server-side web search, advisor and beta features | Depend on the model and upstream protocol support. A gateway URL cannot supply missing server-side capabilities. |

Native Messages routes preserve the existing protocol handling, including
tool schemas, streaming, reasoning signatures and provider beta headers.
Translated routes are not a promise of full Anthropic feature parity.
ModelBridge does not grant blanket permissions, install MCP tools, enable
Chrome/computer access, forge subscription authentication, or disable
experimental capabilities globally to hide compatibility errors.

Official references, checked December 6, 2026:

- [Gateway compatibility](https://code.claude.com/docs/en/llm-gateway-protocol)
- [Gateway connection and precedence](https://code.claude.com/docs/en/llm-gateway-connect)
- [Credential helper settings](https://code.claude.com/docs/en/settings-reference#apikeyhelper)
- [Model configuration](https://code.claude.com/docs/en/model-config)
- [Chrome integration](https://code.claude.com/docs/en/chrome)
- [CLI computer use](https://code.claude.com/docs/en/computer-use)

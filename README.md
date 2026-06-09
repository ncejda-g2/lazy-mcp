# lazy-mcp

An [opencode](https://opencode.ai) plugin that loads MCP servers **lazily**.

Instead of registering every MCP server's tools into the model's context up front,
`lazy-mcp` exposes just three meta-tools and a one-line inventory in the system
prompt. The model discovers and calls MCP tools on demand:

- `list_mcp_tools(server)` — list tool names for one connected MCP server
- `get_mcp_tool(server, tool)` — fetch one tool's full schema
- `call_mcp_tool(server, tool, arguments)` — call a tool after inspecting it

This keeps your context small even with many MCP servers configured, while still
giving the agent full access when it needs a specific tool.

It supports local (stdio) servers, remote (streamable HTTP) servers, and remote
servers behind OAuth 2.1 + PKCE (with a one-time browser login).

## Install with an opencode agent (easiest)

Paste this prompt into opencode and let the agent do the setup:

```
Install the lazy-mcp opencode plugin from https://github.com/ncejda-g2/lazy-mcp into my opencode config. Steps:

1. Download plugins/lazy-mcp.ts from that repo's raw URL
   (https://raw.githubusercontent.com/ncejda-g2/lazy-mcp/master/plugins/lazy-mcp.ts)
   and save it to ~/.config/opencode/plugins/lazy-mcp.ts (create the dir if needed).

2. Ensure ~/.config/opencode/package.json exists and has "type": "module" plus these
   dependencies, MERGING into any existing deps (do not overwrite the file):
     "@modelcontextprotocol/sdk": "latest"
     "@opencode-ai/plugin": "1.15.7"
   Then run `bun install` (or `npm install`) in ~/.config/opencode.

3. In ~/.config/opencode/opencode.json, add this absolute path to the "plugin" array,
   MERGING into existing config (create the array if absent), with my real home dir:
     "file://<HOME>/.config/opencode/plugins/lazy-mcp.ts"

4. Download lazy-mcp.example.json from the repo to ~/.config/opencode/lazy-mcp.json
   ONLY if that file does not already exist. Leave the placeholder credentials for me
   to fill in — do not invent tokens. Tell me which fields I need to edit.

Then tell me to restart opencode. Do not commit ~/.config/opencode/lazy-mcp.json anywhere.
```

The agent handles the JSON merges and absolute-path resolution that trip up a plain
copy/paste. After it finishes, edit `~/.config/opencode/lazy-mcp.json` with your own
credentials and restart opencode.

## Install manually

1. **Copy the plugin** into your opencode plugins directory:

   ```sh
   mkdir -p ~/.config/opencode/plugins
   cp plugins/lazy-mcp.ts ~/.config/opencode/plugins/lazy-mcp.ts
   ```

2. **Add the dependencies** to `~/.config/opencode/package.json` (create it if it
   doesn't exist), then install with `bun install` (or `npm install`):

   ```json
   {
     "type": "module",
     "dependencies": {
       "@modelcontextprotocol/sdk": "latest",
       "@opencode-ai/plugin": "1.15.7"
     }
   }
   ```

3. **Register the plugin** in `~/.config/opencode/opencode.json`:

   ```json
   {
     "plugin": [
       "file:///ABSOLUTE/PATH/TO/.config/opencode/plugins/lazy-mcp.ts"
     ]
   }
   ```

   Use your real absolute home path (e.g. `/Users/you/.config/...`).

4. **Create your MCP config.** Copy the example and fill in your own
   credentials. **This file holds secrets — never commit it.**

   ```sh
   cp lazy-mcp.example.json ~/.config/opencode/lazy-mcp.json
   # then edit ~/.config/opencode/lazy-mcp.json with your tokens
   ```

   If `~/.config/opencode/lazy-mcp.json` is absent, the plugin falls back to the
   `mcp` block in `opencode.json`, then to `~/.pi/agent/mcp/servers.json`.

5. **Restart opencode.** On startup you'll see a "Lazy MCP inventory" line in the
   system prompt listing your connected servers.

## Config reference

Each entry under `mcp` is a server. Keys:

| Field         | Type     | Notes                                                      |
|---------------|----------|------------------------------------------------------------|
| `type`        | string   | `"local"` (stdio) or `"remote"` (HTTP)                     |
| `description` | string   | Shown in the inventory; inferred from name if omitted      |
| `command`     | string[] | For local servers: executable + args                       |
| `environment` | object   | For local servers: extra env vars                          |
| `url`         | string   | For remote servers                                         |
| `headers`     | object   | For remote servers: e.g. `Authorization`                   |
| `oauth`       | boolean  | Remote only: use OAuth 2.1 + PKCE browser login            |
| `scope`       | string   | OAuth scope, if required                                   |
| `timeout`     | number   | Per-call timeout in ms (default 60000)                     |
| `enabled`     | boolean  | Set `false` to skip a server                               |

OAuth tokens are cached under `~/.config/opencode/.mcp-auth/` (also gitignored),
so the browser login only happens once.

## Security

`lazy-mcp.json` and `.mcp-auth/` are gitignored on purpose — they contain live API
keys and OAuth tokens. Only ever share `lazy-mcp.example.json` with placeholders.

# Connection examples

These examples contain no bearer token. The extension writes the durable stdio registration through the **Add MCP Server to Agents...** command; external clients should use the same stable launcher pattern.

## Stdio, user scope

```json
{
  "mcpServers": {
    "vscode-iteration-mcp": {
      "type": "stdio",
      "command": "node",
      "args": [
        "<runtime-home>\\bin\\vscode-iteration-mcp-bridge.js",
        "--port",
        "0"
      ]
    }
  }
}
```

User and System registrations omit `--workspace`. The bridge resolves the owning open VS Code window from its current working directory and requested port. A Project registration adds:

```text
--workspace <absolute-workspace-root> --port <requested-port>
```

The requested port is the effective Settings/override value. `0` means automatic assignment; it is not replaced by the currently bound OS port in the configuration.

## Routing to other windows

One stdio registration reaches every trusted VS Code window open for the user. `--workspace` and `--port` only choose the default window. Any tool call can name another window with a `workspace` argument, for example:

```json
{ "name": "terminal_list", "arguments": { "workspace": "C:\\Source\\OtherProject" } }
```

The path may be a workspace folder, a `.code-workspace` file, or a path inside a folder; the port setting does not apply to it. Call `workspace_list` to see the windows, their folders, and which one is the default. Without `workspace`, a call goes to the default window, and if no window owns the default it returns an error that names `workspace` and `workspace_list`. Terminal and debug IDs belong to one window, so pass the same `workspace` on follow-up calls.

## HTTP, current window only

Use **Copy HTTP Client Configuration** while the server is running for a temporary connection. It includes a live bearer token and is intentionally not suitable for committing or long-term agent configuration. Prefer the stdio bridge for durable setup.

## First connection check

1. Open a trusted local workspace in VS Code.
2. Confirm the sidebar shows a running MCP Server and an actual bound port.
3. Use **Add MCP Server to Agents...** and choose the required agent(s), scope, and root.
4. Install the bundled skill with **Manage** in the sidebar's Skill section (or **Install Skill...** from the Command Palette) when the agent needs tool workflow guidance.
5. Ask the configured client to list tools and call `test_echo` in test mode, or use a supported debug/terminal tool in a normal development session.

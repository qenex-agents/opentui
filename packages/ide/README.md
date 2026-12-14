# QENEX IDE

A terminal IDE: a file tree, a tabbed editor with language-server support, an integrated
terminal, a problems panel and an agent panel that talks to AI agents. It ships as one
self-contained executable.

The agent panel speaks two protocols and renders both as the same conversation:

- **ACP** (Agent Client Protocol): an agent the IDE starts as a child process, for example
  `gemini --experimental-acp` or `claude-code-acp`.
- **QENEX**: an agent reached over its HTTP API.

## Run

```sh
bun run dev [path]          # or: bun src/main.ts [path]
```

`path` is a file or folder; it defaults to the current directory.

| Option          | Effect                                                  |
| --------------- | ------------------------------------------------------- |
| `--no-terminal` | Start without the integrated terminal.                  |
| `--smoke`       | Render one frame without a terminal, print it and exit. |
| `--version`     | Print the version.                                      |
| `--help`        | Print the usage.                                        |

| Variable           | Effect                                                              |
| ------------------ | ------------------------------------------------------------------- |
| `QENEX_IDE_CONFIG` | Path to the user config file.                                       |
| `QENEX_IDE_LOG`    | Path to a file that receives language server and agent diagnostics. |

## Build

```sh
bun run build
```

This writes `dist/qenex-ide` (`dist/qenex-ide.exe` on Windows), which embeds the OpenTUI
native library, the syntax-highlighting worker and everything else it needs: it runs without
Bun, Node or any file beside it. Unless `--no-verify` is given, a build for the current
machine runs the executable's `--smoke` mode and fails if it does not render.

| Flag                | Effect                                                                         |
| ------------------- | ------------------------------------------------------------------------------ |
| `--outfile <path>`  | Write the executable somewhere else.                                           |
| `--target <target>` | Build for another platform, for example `bun-linux-x64` or `bun-darwin-arm64`. |
| `--no-verify`       | Do not run the smoke test.                                                     |

A build embeds the native library of its target, so the `@opentui/core-<platform>-<arch>`
package must be installed for that target: `bun install` installs the build machine's, and
`bun install --target <target>` (for example `bun install --target bun-linux-x64`) one for
another platform.

## Keys

| Key                 | Command                              |
| ------------------- | ------------------------------------ |
| `Ctrl+Q`            | Quit                                 |
| `Ctrl+S`            | Save file                            |
| `Ctrl+P`            | Go to file…                          |
| `Ctrl+Shift+P`      | Show all commands                    |
| `Ctrl+O`            | Go to symbol in file…                |
| `Ctrl+T`            | Go to symbol in workspace…           |
| `Ctrl+G`            | Go to line…                          |
| `Alt+W`             | Close tab                            |
| `Ctrl+PageDown/Up`  | Next / previous tab                  |
| `Ctrl+1` … `Ctrl+4` | Focus files, editor, terminal, agent |
| `Ctrl+Shift+B`      | Toggle files panel                   |
| `Alt+T`             | Toggle terminal panel                |
| `Alt+D`             | Toggle problems panel                |
| `Ctrl+Shift+G`      | Toggle agent panel                   |
| `Ctrl+Shift+A`      | Switch agent…                        |
| `Ctrl+Space`        | Show completions                     |
| `Alt+K`             | Show hover                           |
| `Alt+.`             | Show code actions                    |
| `F12`               | Go to definition                     |
| `Shift+F12`         | Find references                      |
| `F2`                | Rename symbol                        |
| `Shift+Alt+F`       | Format document                      |
| `F8` / `Shift+F8`   | Next / previous problem              |

In the agent panel, `1`–`9` answer a permission request and `Esc` cancels the turn.

## Configuration

The IDE reads a user config file and a project config file. The project file wins entry by
entry. A string may use `${env:NAME}`, which expands to the environment variable.

- User: `$QENEX_IDE_CONFIG`, else `qenex-ide/config.json` in the platform config directory
  (`%APPDATA%` on Windows, `$XDG_CONFIG_HOME` or `~/.config` elsewhere).
- Project: `.qenex-ide.json` or `qenex-ide.json` in the workspace root.

```json
{
  "lsp": {
    "servers": {
      "typescript": { "command": "typescript-language-server", "args": ["--stdio"] },
      "my-language": {
        "command": "my-language-server",
        "args": ["--stdio"],
        "languages": ["mylang"],
        "rootMarkers": ["mylang.toml"],
        "settings": { "mylang": { "format": { "semicolons": true } } },
        "enabled": true
      }
    }
  },
  "agents": {
    "gemini": { "command": "gemini", "args": ["--experimental-acp"], "label": "Gemini" }
  },
  "qenex": {
    "url": "http://127.0.0.1:3001",
    "username": "${env:QENEX_USER}",
    "password": "${env:QENEX_PASSWORD}",
    "label": "QENEX"
  },
  "mcpServers": {
    "openbot": { "command": "npx", "args": ["-y", "openbot-mcp"], "env": { "MCP_TOKEN": "${env:MCP_TOKEN}" } },
    "remote": { "type": "http", "url": "https://mcp.example/eve", "headers": { "Authorization": "Bearer ${env:MCP_TOKEN}" } }
  }
}
```

A language server starts the first time a file of one of its languages is opened. Built-in
servers cover TypeScript, Python, Go, Rust, C/C++, JSON, YAML, TOML, HTML, CSS, shell,
Markdown, Zig, PHP, Ruby, Terraform, C#, Kotlin and Swift; each needs its command on `PATH`.
An entry under `lsp.servers` is merged over the built-in server with the same id, and a
configured server is considered before the built-in ones. Set `"enabled": false` to keep a
built-in server from starting.

An agent that needs authentication is reported as such; sign in with the agent's own CLI
first. The IDE offers an agent file access through ACP and commands through the `terminal/*`
requests: a command runs in the workspace, its output is kept up to the byte limit the agent
sets, and the agent can kill it or release it. The terminal panel is the user's own shell.

An `mcpServers` entry is given to every ACP agent at `session/new`. `command` names a stdio
server, `type: "http"` or `type: "sse"` with `url` names a remote one, and `enabled: false`
keeps an entry that the project config replaced. The QENEX transport uses the agent's own
tools and is not given MCP servers.

## Source layout

| Path               | Contents                                                                   |
| ------------------ | -------------------------------------------------------------------------- |
| `src/main.ts`      | Command line, startup and shutdown.                                        |
| `src/app.ts`       | The IDE: panes, commands and keys.                                         |
| `src/ui/`          | Editor, popups, quick pick, agent panel, terminal pane and theme.          |
| `src/workspace/`   | Documents, file tree, URIs and text edits.                                 |
| `src/lsp/`         | Language servers: process, JSON-RPC, document sync and features.           |
| `src/acp/`         | ACP agents: process, sessions and the update-to-transcript mapping.        |
| `src/qenex/`       | QENEX agents: HTTP client, session stream and event-to-transcript mapping. |
| `src/agent/`       | The transcript model both agent transports reduce to.                      |
| `src/jsonrpc/`     | JSON-RPC connection, framing and child processes.                          |
| `src/testing/`     | In-memory peers used by the tests.                                         |
| `scripts/build.ts` | The single-executable build.                                               |

## Checks

```sh
bun test
bun run typecheck
```

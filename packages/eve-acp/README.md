# QENEX Eve ACP

An **Agent Client Protocol (ACP)** server for the QENEX `/eve/v1` agent API. It lets an ACP
client — OpenBot, the QENEX IDE, Zed — run the QENEX agent as if it were a local agent, and it
ships as an installable command or as one self-contained executable.

One ACP session is one QENEX session. A prompt is one delivery, and the events the agent
streams become `session/update` notifications: answer text, reasoning, tool calls and plans.
An interaction the agent opens becomes a `session/request_permission` request, and the answer
is sent back to the agent.

## Install

```sh
npm install -g @qenex/eve-acp     # from the npm registry, after publishing
bun add -g @qenex/eve-acp        # or with Bun
```

The npm entry is one JavaScript file and runs on Windows, macOS and Linux, on x64 and ARM64,
with Node 22 or newer or with Bun.

A self-contained executable needs neither Node nor Bun. Build the host executable, or every
target, from this repository:

```sh
bun install
bun run build                    # dist/cli.js and the host executable
bun run build:all                # dist/cli.js and every target below
./dist/qenex-eve-acp --version
```

| File                              | Platform                           |
| --------------------------------- | ---------------------------------- |
| `qenex-eve-acp-windows-x64.exe`   | Windows x64                        |
| `qenex-eve-acp-windows-arm64.exe` | Windows on ARM                     |
| `qenex-eve-acp-macos-x64`         | macOS on Intel                     |
| `qenex-eve-acp-macos-arm64`       | macOS on Apple silicon             |
| `qenex-eve-acp-linux-x64`         | Linux, glibc, x64                  |
| `qenex-eve-acp-linux-arm64`       | Linux, glibc, ARM64                |
| `qenex-eve-acp-linux-x64-musl`    | Alpine and other musl Linux, x64   |
| `qenex-eve-acp-linux-arm64-musl`  | Alpine and other musl Linux, ARM64 |

`dist/qenex-eve-acp` (`dist/qenex-eve-acp.exe` on Windows) is a copy of the host target, for the
command lines in this file. Cross-building works from any OS: `bun run build -- --target
bun-linux-arm64` builds only that target, and `--target` repeats.

The executables are not code signed. macOS Gatekeeper and Windows SmartScreen warn on first use;
allow the file in System Settings > Privacy & Security, or choose "More info" > "Run anyway".
The npm entry has no such warning.

## Run

```sh
# ACP over stdio, for OpenBot's local custom agent or an editor that spawns agents
QENEX_EVE_URL=http://127.0.0.1:3001 qenex-eve-acp

# ACP over WebSocket at /eve/acp, for OpenBot's remote custom agent
qenex-eve-acp --serve --url http://127.0.0.1:3001 --token change-me
```

### OpenBot, local agent

Add a custom ACP agent whose command is `qenex-eve-acp`, with these environment variables:

| Variable                                    | Value                                                            |
| ------------------------------------------- | ---------------------------------------------------------------- |
| `QENEX_EVE_URL`                             | Base URL of the QENEX agent, for example `http://127.0.0.1:3001` |
| `QENEX_EVE_USERNAME` / `QENEX_EVE_PASSWORD` | HTTP Basic credentials                                           |
| `QENEX_EVE_TOKEN`                           | Bearer token, used instead of Basic credentials                  |

### OpenBot, remote agent

Start the endpoint on the host:

```sh
qenex-eve-acp --serve \
  --url http://127.0.0.1:3001 \
  --token "$(openssl rand -hex 24)" \
  --host 0.0.0.0 --hosts openbot.example
```

Then add a remote custom agent in OpenBot with:

| Field        | Value                                |
| ------------ | ------------------------------------ |
| URL          | `wss://openbot.example:3477/eve/acp` |
| Bearer token | the token given to `--token`         |

`GET /health` answers the status of the endpoint.

## Configuration

A flag wins over its environment variable; the environment variable wins over the default.

| Flag                       | Variable                           | Default                     | Effect                                       |
| -------------------------- | ---------------------------------- | --------------------------- | -------------------------------------------- |
| `--url`                    | `QENEX_EVE_URL`                    | — (required)                | Base URL of the QENEX agent                  |
| `--username`               | `QENEX_EVE_USERNAME`               | —                           | HTTP Basic user                              |
| `--password`               | `QENEX_EVE_PASSWORD`               | —                           | HTTP Basic password                          |
| `--bearer`                 | `QENEX_EVE_TOKEN`                  | —                           | Bearer token for the agent, instead of Basic |
| `--label`                  | `QENEX_EVE_LABEL`                  | `QENEX`                     | Agent label                                  |
| `--stream-idle-timeout-ms` | `QENEX_EVE_STREAM_IDLE_TIMEOUT_MS` | `30000`                     | Stream read timeout                          |
| `--host`                   | `QENEX_EVE_ACP_HOST`               | `127.0.0.1`                 | Endpoint bind address                        |
| `--port`                   | `QENEX_EVE_ACP_PORT`               | `3477`                      | Endpoint port                                |
| `--token`                  | `QENEX_EVE_ACP_TOKEN`              | — (required with `--serve`) | Endpoint bearer token                        |
| `--hosts`                  | `QENEX_EVE_ACP_HOSTS`              | any                         | Accepted `Host` names, comma separated       |
| `--max-connections`        | `QENEX_EVE_ACP_MAX_CONNECTIONS`    | `8`                         | Open connection cap                          |
| `--idle-timeout-ms`        | `QENEX_EVE_ACP_IDLE_TIMEOUT_MS`    | `1800000`                   | Close an idle connection; `0` keeps it       |

## Security

The endpoint requires a bearer token before it accepts an upgrade. It listens on `127.0.0.1`
by default; a public address needs an explicit `--host` and a token. Set `--hosts` to accept
only the names a client uses. The adapter advertises no file-system or terminal capabilities:
the QENEX agent runs its own tools, and the adapter passes their results through.

## Protocol notes

- ACP version 1. Prompts are text. Images and audio are not accepted.
- `session/new` ignores `cwd`: the QENEX agent works in its own workspace.
- `session/cancel` calls `/eve/v1/session/{id}/cancel`. `session/close` ends the session.
- A turn that fails is shown to the client as an `Error: …` message, then `end_turn`.

## Development

```sh
bun test                 # the fake QENEX server and the ACP end-to-end check
bun run typecheck
bun run build            # cli.js and the host executable
bun run build:all        # cli.js and every supported target
```

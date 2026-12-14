#!/usr/bin/env node
/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 QENEX LTD
 */

/**
 * QENEX Eve ACP: an Agent Client Protocol server for the QENEX `/eve/v1` agent API.
 */

import { Readable, Writable } from "node:stream"
import { ndJsonStream } from "@agentclientprotocol/sdk"
import { createEveAcpAgent } from "./acp/agent.js"
import { parseCommand } from "./config.js"
import { errorMessage } from "./json.js"
import { serveEveAcp } from "./server.js"
import { VERSION } from "./version.js"

const HELP = `QENEX Eve ACP ${VERSION}
An Agent Client Protocol server for the QENEX /eve/v1 agent API.

Usage:
  qenex-eve-acp [options]           ACP over stdio (default)
  qenex-eve-acp --serve [options]   ACP over WebSocket at /eve/acp

QENEX agent:
  --url <url>                       Agent base URL             QENEX_EVE_URL
  --username <name>                 HTTP Basic user            QENEX_EVE_USERNAME
  --password <password>             HTTP Basic password        QENEX_EVE_PASSWORD
  --bearer <token>                  Bearer token instead       QENEX_EVE_TOKEN
  --label <text>                    Agent label                QENEX_EVE_LABEL
  --stream-idle-timeout-ms <ms>     Stream read timeout        QENEX_EVE_STREAM_IDLE_TIMEOUT_MS

Endpoint (--serve):
  --host <host>                     Bind address               QENEX_EVE_ACP_HOST (127.0.0.1)
  --port <port>                     Port                       QENEX_EVE_ACP_PORT (3477)
  --token <token>                   Bearer token (required)    QENEX_EVE_ACP_TOKEN
  --hosts <a,b>                     Accepted Host names        QENEX_EVE_ACP_HOSTS
  --max-connections <n>             Connection cap             QENEX_EVE_ACP_MAX_CONNECTIONS (8)
  --idle-timeout-ms <ms>            Idle close, 0 keeps        QENEX_EVE_ACP_IDLE_TIMEOUT_MS (1800000)

Other:
  -h, --help                        Show this help
  -v, --version                     Show the version

Examples:
  QENEX_EVE_URL=http://127.0.0.1:3001 qenex-eve-acp
  qenex-eve-acp --serve --url http://127.0.0.1:3001 --token change-me
`

function log(text: string): void {
  process.stderr.write(`[qenex-eve-acp] ${text}\n`)
}

async function main(): Promise<void> {
  const command = parseCommand(process.argv.slice(2))
  if (command.kind === "help") {
    process.stdout.write(HELP)
    return
  }
  if (command.kind === "version") {
    process.stdout.write(`QENEX Eve ACP ${VERSION}\n`)
    return
  }

  const options = { ...command.eve, version: VERSION, onLog: log }

  if (command.kind === "serve") {
    const server = await serveEveAcp({ ...options, ...command.endpoint })
    log(`QENEX Eve ACP ${VERSION} listens on ${server.url}`)
    log(`Bound to ${server.bind}. Add the URL and the token to OpenBot as a remote agent.`)
    const stop = (): void => {
      log("stopping")
      void server.close().finally(() => process.exit(0))
    }
    process.once("SIGINT", stop)
    process.once("SIGTERM", stop)
    return
  }

  const stream = ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>,
  )
  const { app, shutdown } = createEveAcpAgent(options)
  const connection = app.connect(stream)
  connection.closed.catch(() => {
    // The client closing the connection is a normal shutdown path.
  })
  await connection.closed
  await shutdown()
}

main().catch((error: unknown) => {
  process.stderr.write(`qenex-eve-acp: ${errorMessage(error)}\n`)
  process.exit(1)
})

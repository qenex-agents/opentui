/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 QENEX LTD
 */

/**
 * The remote transport: an ACP endpoint over WebSocket at `/eve/acp`, with a bearer token,
 * a connection cap, a host check and an idle timeout, like the bridge's `/acp` endpoint.
 *
 * A client connects to `ws://<host>:<port>/eve/acp` with `Authorization: Bearer <token>`.
 * Every connection gets its own agent, so its sessions and its stream are its own.
 */

import { timingSafeEqual } from "node:crypto"
import { createServer, type Server } from "node:http"
import type { Duplex } from "node:stream"
import { WebSocketServer, type WebSocket } from "ws"
import { AcpServer } from "@agentclientprotocol/sdk/experimental/server"
import { createNodeWebSocketUpgradeHandler } from "@agentclientprotocol/sdk/experimental/node"
import { createEveAcpAgent, type EveAcpOptions } from "./acp/agent.js"
import { errorMessage } from "./json.js"

export interface ServeOptions extends EveAcpOptions {
  readonly host: string
  /** Port to listen on. 0 picks a free port. */
  readonly port: number
  /** Bearer token a client must send. */
  readonly token: string
  /** Hostnames accepted in the Host header. Empty accepts any host. */
  readonly allowedHosts: readonly string[]
  readonly maxConnections: number
  /** Close a connection after this long without traffic. 0 keeps it open. */
  readonly idleTimeoutMs: number
}

export interface EveAcpServer {
  /** The address a client connects to. A wildcard bind shows the loopback address. */
  readonly url: string
  /** The address the server is bound to. */
  readonly bind: string
  readonly port: number
  close(): Promise<void>
}

const ENDPOINT = "/eve/acp"
const HEALTH_ENDPOINT = "/health"
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024
const MAX_BUFFERED_BYTES = 64 * 1024 * 1024
const HEARTBEAT_MS = 30_000

export async function serveEveAcp(options: ServeOptions): Promise<EveAcpServer> {
  const acp = new AcpServer({
    createAgent: () => {
      const { app, shutdown } = createEveAcpAgent(options)
      app.onConnect((connection) => {
        void connection.closed
          .then(() => shutdown())
          .catch((error) => options.onLog?.(`ACP connection shutdown failed: ${errorMessage(error)}`))
      })
      return app
    },
  })

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES })
  const upgrade = createNodeWebSocketUpgradeHandler(acp, wss)
  const lastActive = new Map<WebSocket, number>()
  const answered = new Set<WebSocket>()

  const touch = (socket: WebSocket): void => {
    if (lastActive.has(socket)) lastActive.set(socket, Date.now())
  }

  wss.on("connection", (socket) => {
    lastActive.set(socket, Date.now())
    answered.add(socket)
    const send = socket.send.bind(socket) as (data: unknown, ...rest: unknown[]) => void
    socket.send = ((data: unknown, ...rest: unknown[]) => {
      touch(socket)
      return send(data, ...rest)
    }) as typeof socket.send
    socket.on("message", () => touch(socket))
    socket.on("pong", () => answered.add(socket))
    socket.on("close", () => {
      lastActive.delete(socket)
      answered.delete(socket)
    })
    socket.on("error", () => {
      lastActive.delete(socket)
      answered.delete(socket)
    })
    options.onLog?.(`ACP connection opened (${lastActive.size} open)`)
  })

  const heartbeat = setInterval(() => {
    const now = Date.now()
    for (const socket of wss.clients) {
      if (!answered.has(socket)) {
        socket.terminate()
        continue
      }
      answered.delete(socket)
      socket.ping()
      if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
        socket.close(1008, "Client is not reading")
        continue
      }
      const seen = lastActive.get(socket) ?? now
      if (options.idleTimeoutMs > 0 && now - seen > options.idleTimeoutMs) {
        socket.close(1001, "Idle timeout")
      }
    }
  }, HEARTBEAT_MS)
  heartbeat.unref()

  const server: Server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0]
    if (req.method === "GET" && path === HEALTH_ENDPOINT) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          ok: true,
          name: "qenex-eve-acp",
          version: options.version,
          connections: lastActive.size,
        }),
      )
      return
    }
    res.writeHead(404, { "content-type": "text/plain" })
    res.end("Not Found")
  })

  server.on("upgrade", (req, socket: Duplex, head: Buffer) => {
    const path = (req.url ?? "/").split("?")[0]
    if (path !== ENDPOINT) {
      rejectUpgrade(socket, 404, "Not Found")
      return
    }
    if (!hostAllowed(req.headers.host ?? "", options.allowedHosts)) {
      rejectUpgrade(socket, 403, "Forbidden")
      return
    }
    if (!tokenAccepted(req.headers.authorization, options.token)) {
      rejectUpgrade(socket, 401, "Unauthorized")
      return
    }
    if (lastActive.size >= options.maxConnections) {
      rejectUpgrade(socket, 503, "Server at capacity")
      return
    }
    upgrade(req, socket, head)
  })

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(options.port, options.host, () => {
      server.off("error", reject)
      resolve()
    })
  })

  const address = server.address()
  const port = typeof address === "object" && address !== null ? address.port : options.port
  const wildcard = options.host === "0.0.0.0" || options.host === "::" || options.host === "[::]"
  const local = wildcard ? (options.host.includes(":") ? "::1" : "127.0.0.1") : options.host

  return {
    url: `ws://${formatHost(local)}:${port}${ENDPOINT}`,
    bind: `${formatHost(options.host)}:${port}`,
    port,
    async close() {
      clearInterval(heartbeat)
      await acp.close().catch((error) => options.onLog?.(`ACP server close failed: ${errorMessage(error)}`))
      await new Promise<void>((resolve) => wss.close(() => resolve()))
      await new Promise<void>((resolve) => server.close(() => resolve()))
      lastActive.clear()
      answered.clear()
    },
  }
}

function tokenAccepted(header: string | undefined, token: string): boolean {
  if (token === "") return false
  const match = /^Bearer\s+(.+)$/i.exec(header ?? "")
  if (!match?.[1]) return false
  const given = Buffer.from(match[1], "utf8")
  const expected = Buffer.from(token, "utf8")
  return given.length === expected.length && timingSafeEqual(given, expected)
}

function hostAllowed(host: string, allowed: readonly string[]): boolean {
  if (allowed.length === 0) return true
  const name = (host.split(":")[0] ?? "").toLowerCase()
  return allowed.some((entry) => entry === "*" || entry.toLowerCase() === name)
}

function formatHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  socket.destroy()
}

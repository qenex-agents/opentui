/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 QENEX LTD
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { client } from "@agentclientprotocol/sdk"
import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client"
import { WebSocket } from "ws"
import { createEveAcpAgent } from "../src/acp/agent.js"
import { serveEveAcp, type EveAcpServer } from "../src/server.js"
import { VERSION } from "../src/version.js"

const TOKEN = "secret"
const encoder = new TextEncoder()

interface EveState {
  controller: ReadableStreamDefaultController<Uint8Array> | null
  buffer: string[]
  position: number
  messages: string[]
  answers: unknown[]
  permission: boolean
}

let state: EveState
let eve: ReturnType<typeof Bun.serve>
let eveUrl = ""
let endpoint: EveAcpServer

function reset(): void {
  state = { controller: null, buffer: [], position: 0, messages: [], answers: [], permission: false }
}

function emit(line: string): void {
  if (state.controller) state.controller.enqueue(encoder.encode(line))
  else state.buffer.push(line)
}

function commit(event: unknown): void {
  state.position += 1
  emit(`${JSON.stringify({ facts: [event], at: String(state.position) })}\n`)
}

function progress(event: unknown): void {
  state.position += 1
  emit(`${JSON.stringify({ progress: event })}\n`)
}

async function eveFetch(request: Request): Promise<Response> {
  const path = new URL(request.url).pathname
  if (request.method === "POST" && path === "/eve/v1/session") {
    return Response.json({ sessionId: "eve_1" })
  }
  if (request.method === "GET" && path === "/eve/v1/session/eve_1/stream") {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        state.controller = controller
        for (const line of state.buffer.splice(0)) controller.enqueue(encoder.encode(line))
      },
      cancel() {
        state.controller = null
      },
    })
    return new Response(body, {
      headers: { "content-type": "application/x-ndjson", "x-eve-stream-version": "27" },
    })
  }
  if (request.method === "POST" && path === "/eve/v1/session/eve_1") {
    const body = (await request.json()) as { message?: string; answers?: unknown[] }
    if (body.message !== undefined) {
      state.messages.push(body.message)
      commit({ type: "turn.started", data: { turnId: "t1", cause: { deliveryId: "d1" } } })
      if (state.permission) {
        commit({
          type: "interaction.opened",
          data: {
            interactionId: "i1",
            request: {
              title: "Run the tests?",
              options: [
                { id: "allow", label: "Allow" },
                { id: "deny", label: "Deny" },
              ],
            },
          },
        })
      } else {
        progress({ type: "content.delta", data: { partId: "p1", delta: "Hello from Eve." } })
        commit({ type: "turn.settled", data: { turnId: "t1", outcome: "completed" } })
      }
      return Response.json({ sessionId: "eve_1", deliveryId: "d1" })
    }
    state.answers = body.answers ?? []
    commit({ type: "turn.settled", data: { turnId: "t1", outcome: "completed" } })
    return Response.json({ sessionId: "eve_1", deliveryId: "d2" })
  }
  if (request.method === "POST" && path.endsWith("/end")) return Response.json({})
  return new Response("Not Found", { status: 404 })
}

/** The HTTP status an upgrade is answered with. */
function refused(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers })
    socket.on("unexpected-response", (_request, response) => {
      response.resume()
      socket.terminate()
      resolve(response.statusCode ?? 0)
    })
    socket.on("open", () => {
      socket.close()
      reject(new Error("the upgrade was accepted"))
    })
    socket.on("error", () => {
      // Answered by unexpected-response.
    })
  })
}

beforeAll(async () => {
  reset()
  eve = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: eveFetch })
  eveUrl = `http://127.0.0.1:${eve.port}`
  endpoint = await serveEveAcp({
    baseUrl: eveUrl,
    version: VERSION,
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    allowedHosts: [],
    maxConnections: 4,
    idleTimeoutMs: 0,
  })
})

afterAll(async () => {
  await endpoint.close()
  eve.stop(true)
})

beforeEach(() => reset())

function chunks(app: ReturnType<typeof client>): string[] {
  const collected: string[] = []
  app.onNotification("session/update", ({ params }) => {
    const update = params.update
    if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
      collected.push(update.content.text)
    }
  })
  return collected
}

describe("QENEX Eve ACP", () => {
  test("runs a prompt through the agent and streams its answer over ACP", async () => {
    const app = client({ name: "test" })
    const text = chunks(app)
    const { app: agentApp, shutdown } = createEveAcpAgent({ baseUrl: eveUrl, version: VERSION })
    const connection = app.connect(agentApp)

    const initialized = await connection.agent.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
    })
    expect(initialized.agentInfo).toMatchObject({ name: "qenex-eve", title: "QENEX Eve" })

    const session = await connection.agent.request("session/new", { cwd: process.cwd(), mcpServers: [] })
    const response = await connection.agent.request("session/prompt", {
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "Say hello." }],
    })

    expect(response.stopReason).toBe("end_turn")
    expect(text.join("")).toBe("Hello from Eve.")
    expect(state.messages).toEqual(["Say hello."])
    await shutdown()
  })

  test("turns an agent interaction into an ACP permission request", async () => {
    state.permission = true
    const asked: unknown[] = []
    const app = client({ name: "test" })
    app.onRequest("session/request_permission", async ({ params }) => {
      asked.push(params)
      return { outcome: { outcome: "selected", optionId: "allow" } }
    })
    const { app: agentApp, shutdown } = createEveAcpAgent({ baseUrl: eveUrl, version: VERSION })
    const connection = app.connect(agentApp)

    await connection.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} })
    const session = await connection.agent.request("session/new", { cwd: process.cwd(), mcpServers: [] })
    const response = await connection.agent.request("session/prompt", {
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "Run the tests." }],
    })

    expect(response.stopReason).toBe("end_turn")
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    })
    expect(state.answers).toEqual([{ interactionId: "i1", optionId: "allow" }])
    await shutdown()
  })

  test("refuses the endpoint without the token and serves it with the token", async () => {
    expect(await refused(endpoint.url, {})).toBe(401)
    expect(await refused(endpoint.url, { authorization: "Bearer wrong" })).toBe(401)

    const app = client({ name: "test" })
    const text = chunks(app)
    const connection = app.connect(
      createWebSocketStream(endpoint.url, { headers: { authorization: `Bearer ${TOKEN}` }, WebSocket }),
    )

    await connection.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} })
    const session = await connection.agent.request("session/new", { cwd: process.cwd(), mcpServers: [] })
    const response = await connection.agent.request("session/prompt", {
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "Say hello." }],
    })

    expect(response.stopReason).toBe("end_turn")
    expect(text.join("")).toBe("Hello from Eve.")
    connection.close()
  })
})

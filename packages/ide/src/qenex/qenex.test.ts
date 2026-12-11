import { describe, expect, test } from "bun:test"

import type { TranscriptItem } from "../agent/transcript.js"
import { failureOf, waitFor } from "../testing/peer.js"
import { TestQenexServer } from "../testing/qenex-server.js"
import { QenexClient } from "./client.js"
import { classifyLine } from "./protocol.js"
import { QenexAgentSession } from "./session.js"
import { followSessionStream } from "./stream.js"

const BASE_URL = "http://qenex.test"
const SESSION_URL = `${BASE_URL}/eve/v1/session/sess_1`
const STREAM_URL = `${SESSION_URL}/stream`

function fact(type: string, data: Record<string, unknown>, scope?: Record<string, unknown>) {
  return scope === undefined ? { type, data } : { type, data, scope }
}

function itemsOf(session: { transcript: { getItems(): readonly TranscriptItem[] } }): readonly TranscriptItem[] {
  return session.transcript.getItems()
}

function pendingPermission(session: {
  transcript: { getItems(): readonly TranscriptItem[] }
}): TranscriptItem | undefined {
  return itemsOf(session).find((item) => item.kind === "permission" && item.status === "pending")
}

/** An opened session whose stream is connected. */
async function opened(options: { token?: string; server?: TestQenexServer } = {}) {
  const server = options.server ?? new TestQenexServer()
  const session = await QenexAgentSession.open({
    client: new QenexClient({ baseUrl: `${BASE_URL}/`, token: options.token, fetch: server.fetch }),
  })
  await waitFor(() => server.streams.length === 1)
  return { server, session }
}

/** The messages and answers the client posted to the session, in order. */
function sends(server: TestQenexServer): readonly { body: unknown }[] {
  return server.requests.filter((request) => request.method === "POST" && request.url === SESSION_URL)
}

/** Sends a prompt and waits until the agent has accepted it. */
async function prompting(server: TestQenexServer, session: QenexAgentSession, text = "Explain this file") {
  const prompt = session.prompt(text)
  const failure = failureOf(prompt)
  await waitFor(() => sends(server).length === 1)
  return { prompt, failure }
}

/** The facts that start turn `t1` for delivery `d1`. */
function turnStarted(deliveryId = "d1", turnId = "t1") {
  return [
    fact("delivery.consumed", { deliveryId, turnId, parts: [{ kind: "text", text: "Explain this file" }] }),
    fact("turn.started", { turnId, cause: { deliveryId }, follows: null }),
  ]
}

describe("QenexAgentSession", () => {
  test("creates a session and follows its stream", async () => {
    const server = new TestQenexServer()
    const client = new QenexClient({ baseUrl: `${BASE_URL}/`, username: "user", password: "pass", fetch: server.fetch })
    const session = await QenexAgentSession.open({ client, label: "QENEX Cloud" })
    await waitFor(() => server.streams.length === 1)

    expect(session.id).toBe("sess_1")
    expect(session.kind).toBe("qenex")
    expect(session.label).toBe("QENEX Cloud")
    expect(server.requests[0]).toMatchObject({ method: "POST", url: `${BASE_URL}/eve/v1/session`, body: undefined })
    expect(server.requests[0]?.headers.get("authorization")).toBe(
      `Basic ${Buffer.from("user:pass").toString("base64")}`,
    )
    expect(server.streams).toEqual([STREAM_URL])
    await session.dispose()
  })

  test("sends a bearer token when one is configured", async () => {
    const { server, session } = await opened({ token: "secret-token" })
    expect(server.requests[0]?.headers.get("authorization")).toBe("Bearer secret-token")
    await session.dispose()
  })

  test("reports an agent that refuses the request", async () => {
    const server = new TestQenexServer()
    server.failWith = { status: 401, body: '{"error":"Invalid credentials"}' }
    const client = new QenexClient({ baseUrl: BASE_URL, fetch: server.fetch })

    expect((await failureOf(QenexAgentSession.open({ client })))?.message).toBe(
      "QENEX returned HTTP 401: Invalid credentials",
    )
  })

  test("streams a turn into the transcript", async () => {
    const { server, session } = await opened()
    const { prompt } = await prompting(server, session)

    expect(sends(server)[0]).toMatchObject({ body: { message: "Explain this file", inbox: "inbox-0" } })
    expect(server.lastRequest?.headers.get("content-type")).toBe("application/json")
    expect(session.isBusy()).toBe(true)

    server.commit(
      ...turnStarted(),
      fact("call.requested", {
        callId: "c1",
        capability: { kind: "tool", name: "read_file", label: "Read main.ts" },
        input: { path: "/workspace/main.ts" },
        owner: { turnId: "t1" },
      }),
    )
    server.progress(fact("content.delta", { partId: "p1", delta: "It " }))
    server.progress(fact("content.delta", { partId: "p1", delta: "works." }))
    server.commit(fact("call.started", { callId: "c1" }))
    server.commit(fact("call.settled", { callId: "c1", outcome: "completed", output: "const a = 1" }))
    server.commit(fact("content.completed", { partId: "p1", kind: "text", phase: "reply", value: "It works." }))
    server.commit(
      fact("turn.settled", { turnId: "t1", outcome: "completed", reply: ["p1"] }),
      fact("delivery.settled", { deliveryId: "d1", outcome: "handled", turnId: "t1" }),
    )
    await prompt

    expect(session.isBusy()).toBe(false)
    expect(itemsOf(session)).toEqual([
      { kind: "user", id: "user:1", text: "Explain this file" },
      {
        kind: "tool",
        id: "c1",
        title: "Read main.ts",
        toolKind: "read",
        status: "completed",
        detail: "/workspace/main.ts",
        output: "const a = 1",
        locations: [],
      },
      { kind: "assistant", id: "p1", text: "It works.", reasoning: "", streaming: false },
    ])
    await session.dispose()
  })

  test("shows narration and reasoning beside the reply", async () => {
    const { server, session } = await opened()
    const { prompt } = await prompting(server, session)

    server.commit(...turnStarted())
    server.progress(fact("content.delta", { partId: "n1", delta: "Let me look." }))
    server.progress(fact("content.delta", { partId: "r1", kind: "reasoning", delta: "The file is small." }))
    server.progress(fact("content.delta", { partId: "p1", delta: "Done." }))
    server.commit(
      fact("content.completed", { partId: "n1", kind: "text", phase: "narration", value: "Let me look." }),
      fact("content.completed", { partId: "r1", kind: "reasoning", phase: "narration", value: "The file is small." }),
      fact("content.completed", { partId: "p1", kind: "text", phase: "reply", value: "Done." }),
      // A part that is not text and never streamed has nothing to show.
      fact("content.completed", {
        partId: "f1",
        kind: "file",
        phase: "reply",
        value: { url: "https://example.test/a" },
      }),
      fact("turn.settled", { turnId: "t1", outcome: "completed" }),
    )
    await prompt

    expect(itemsOf(session).slice(1)).toEqual([
      { kind: "assistant", id: "n1", text: "", reasoning: "Let me look.", streaming: false },
      { kind: "assistant", id: "r1", text: "", reasoning: "The file is small.", streaming: false },
      { kind: "assistant", id: "p1", text: "Done.", reasoning: "", streaming: false },
    ])
    await session.dispose()
  })

  test("shows a tool that failed and a model request that is retried", async () => {
    const { server, session } = await opened()
    const { prompt } = await prompting(server, session)

    server.commit(
      ...turnStarted(),
      fact("call.requested", {
        callId: "c1",
        capability: { kind: "tool", name: "run_command" },
        input: { command: "npm test" },
        owner: { turnId: "t1" },
      }),
      fact("model.retried", {
        runId: "m1",
        attempt: 1,
        error: { code: "RATE_LIMIT", message: "Too many requests", hint: "wait a minute" },
      }),
    )
    server.commit(fact("call.progress", { callId: "c1", output: "running…" }))
    server.commit(
      fact("call.settled", {
        callId: "c1",
        outcome: "failed",
        error: { code: "EXIT", message: "Command exited with code 1" },
      }),
      fact("turn.settled", { turnId: "t1", outcome: "failed", error: { code: "TOOL", message: "A tool failed" } }),
    )

    expect((await failureOf(prompt))?.message).toBe("A tool failed")
    expect(itemsOf(session).slice(1)).toEqual([
      {
        kind: "tool",
        id: "c1",
        title: "run_command",
        toolKind: "execute",
        status: "failed",
        detail: "npm test",
        output: "Command exited with code 1",
        locations: [],
      },
      {
        kind: "notice",
        id: "notice:1",
        level: "warning",
        text: "The model request failed (attempt 2): Too many requests (wait a minute). Retrying.",
      },
    ])
    await session.dispose()
  })

  test("answers an interaction and finishes the turn", async () => {
    const { server, session } = await opened()
    const { prompt } = await prompting(server, session, "Delete everything")

    server.commit(
      ...turnStarted(),
      fact("call.requested", {
        callId: "c1",
        capability: { kind: "tool", name: "delete_file" },
        input: { path: "/workspace/main.ts" },
        owner: { turnId: "t1" },
      }),
      fact("interaction.opened", {
        interactionId: "i1",
        subject: { callId: "c1" },
        request: {
          kind: "approval",
          title: "Delete main.ts?",
          prompt: "This cannot be undone.",
          options: [
            { id: "approve", label: "Approve", style: "primary" },
            { id: "deny", label: "Deny", style: "danger" },
          ],
        },
      }),
      fact("turn.paused", { turnId: "t1", awaiting: [{ interactionId: "i1" }] }),
      fact("delivery.settled", { deliveryId: "d1", outcome: "awaiting-input", turnId: "t1" }),
    )
    await waitFor(() => pendingPermission(session) !== undefined)

    expect(pendingPermission(session)).toEqual({
      kind: "permission",
      id: "i1",
      title: "Delete main.ts?",
      detail: "This cannot be undone.",
      status: "pending",
      options: [
        { id: "approve", label: "Approve", kind: "allow_once" },
        { id: "deny", label: "Deny", kind: "reject_once" },
      ],
    })
    // The turn is paused, not over: the prompt is still waiting for it to end.
    expect(session.isBusy()).toBe(true)

    await session.respond("i1", "deny")
    expect(server.lastRequest).toMatchObject({
      method: "POST",
      url: SESSION_URL,
      body: { answers: [{ interactionId: "i1", optionId: "deny" }], inbox: "inbox-1" },
    })
    expect(itemsOf(session).at(-1)).toMatchObject({ kind: "permission", status: "resolved", selectedOptionId: "deny" })

    server.commit(
      fact("response.submitted", {
        responseId: "r1",
        interactionId: "i1",
        deliveryId: "d2",
        value: { optionId: "deny" },
      }),
      fact("interaction.settled", { interactionId: "i1", outcome: "declined" }),
      fact("call.settled", { callId: "c1", outcome: "rejected", reason: "The user denied the request" }),
      fact("turn.settled", { turnId: "t1", outcome: "completed" }),
    )
    await prompt

    expect(session.isBusy()).toBe(false)
    expect(itemsOf(session).at(-2)).toMatchObject({
      kind: "tool",
      id: "c1",
      status: "failed",
      output: "The user denied the request",
    })
    await session.dispose()
  })

  test("dismisses an interaction that offers no options", async () => {
    const { server, session } = await opened()
    const { prompt } = await prompting(server, session)

    server.commit(
      ...turnStarted(),
      fact("interaction.opened", {
        interactionId: "i1",
        subject: { turnId: "t1" },
        request: {
          kind: "sign-in",
          title: "Sign in",
          prompt: "Open the page",
          signIn: { name: "github", url: "https://example.test/signin" },
        },
      }),
    )
    await waitFor(() => pendingPermission(session) !== undefined)
    expect(pendingPermission(session)).toEqual({
      kind: "permission",
      id: "i1",
      title: "Sign in",
      detail: "Open the page\nOpen https://example.test/signin",
      status: "pending",
      options: [{ id: "", label: "Dismiss", kind: "other" }],
    })

    await session.respond("i1", "")
    expect(server.lastRequest?.body).toEqual({ answers: [{ interactionId: "i1" }], inbox: "inbox-1" })

    server.commit(
      fact("interaction.settled", { interactionId: "i1", outcome: "invalid" }),
      fact("turn.settled", { turnId: "t1", outcome: "completed" }),
    )
    await prompt
    await session.dispose()
  })

  test("refuses an answer to a request that is not waiting for one", async () => {
    const { server, session } = await opened()
    const { prompt } = await prompting(server, session)
    server.commit(...turnStarted(), fact("turn.settled", { turnId: "t1", outcome: "completed" }))
    await prompt

    const message = "That permission request is no longer waiting for an answer"
    expect((await failureOf(session.respond("i1", "approve")))?.message).toBe(message)
    expect(sends(server)).toHaveLength(1)
    await session.dispose()
  })

  test("cancels the turn the agent is running", async () => {
    const { server, session } = await opened()
    const { prompt } = await prompting(server, session, "Long task")

    server.commit(
      ...turnStarted(),
      fact("call.requested", {
        callId: "c1",
        capability: { kind: "tool", name: "run_command" },
        input: { command: "sleep 100" },
        owner: { turnId: "t1" },
      }),
    )
    await waitFor(() => itemsOf(session).length === 2)

    await session.cancel()
    expect(server.lastRequest).toMatchObject({ method: "POST", url: `${SESSION_URL}/cancel`, body: { turnId: "t1" } })
    expect(session.isBusy()).toBe(true)

    server.commit(
      fact("call.settled", { callId: "c1", outcome: "interrupted" }),
      fact("turn.settled", { turnId: "t1", outcome: "cancelled" }),
    )
    await prompt
    expect(session.isBusy()).toBe(false)
    await session.dispose()
  })

  test("rejects a message the agent refuses", async () => {
    const { server, session } = await opened()
    const { failure } = await prompting(server, session)

    server.commit(
      fact("delivery.settled", { deliveryId: "d1", outcome: "refused", reason: "A turn is already running" }),
    )

    expect((await failure)?.message).toBe("A turn is already running")
    expect(session.isBusy()).toBe(false)
    expect(itemsOf(session)).toEqual([{ kind: "user", id: "user:1", text: "Explain this file" }])
    await session.dispose()
  })

  test("settles a delivery that ended before the send returned", async () => {
    const { server, session } = await opened()
    server.responseDelayMs = 30
    const { failure } = await prompting(server, session)

    // The agent answers while the client is still waiting for the send to be accepted.
    server.commit(fact("delivery.settled", { deliveryId: "d1", outcome: "refused", reason: "The session is busy" }))

    expect((await failure)?.message).toBe("The session is busy")
    await session.dispose()
  })

  test("refuses a second prompt while one is running", async () => {
    const { server, session } = await opened()
    const { prompt } = await prompting(server, session)

    expect((await failureOf(session.prompt("And this?")))?.message).toBe(
      "The agent is still working on the previous message",
    )
    expect(sends(server)).toHaveLength(1)

    server.commit(...turnStarted(), fact("turn.settled", { turnId: "t1", outcome: "completed" }))
    await prompt
    await session.dispose()
  })

  test("notices when the agent ends the session", async () => {
    const { server, session } = await opened()
    const { failure } = await prompting(server, session)

    server.commit(
      ...turnStarted(),
      fact("session.ended", { outcome: "failed", error: { code: "SHUTDOWN", message: "The agent is restarting" } }),
    )

    expect((await failure)?.message).toBe("The agent ended the session: The agent is restarting")
    expect(itemsOf(session).at(-1)).toEqual({
      kind: "notice",
      id: "notice:1",
      level: "error",
      text: "The agent ended the session: The agent is restarting",
    })
    expect((await failureOf(session.prompt("Still there?")))?.message).toBe(
      "The agent ended the session: The agent is restarting",
    )
    await session.dispose()
  })

  test("refuses a session stream format it does not read", async () => {
    const server = new TestQenexServer()
    server.streamVersion = "26"
    const { session } = await opened({ server })
    await waitFor(() => itemsOf(session).length === 1)

    const message =
      "The connection to the agent ended: The agent's session stream is version 26; this IDE reads version 27"
    expect(itemsOf(session)[0]).toEqual({ kind: "notice", id: "notice:1", level: "error", text: message })
    expect((await failureOf(session.prompt("Hello")))?.message).toBe(message)
    expect(sends(server)).toHaveLength(0)
    await session.dispose()
  })

  test("ends the session and fails the pending prompt when disposed", async () => {
    const { server, session } = await opened()
    const { failure } = await prompting(server, session)
    await session.dispose()
    await session.dispose()

    expect((await failure)?.message).toBe("The agent session has ended")
    expect(server.lastRequest).toMatchObject({ method: "POST", url: `${SESSION_URL}/end`, body: {} })
    expect((await failureOf(session.prompt("Hello")))?.message).toBe("The agent session has ended")
  })
})

describe("followSessionStream", () => {
  test("resumes where it left off after a dropped connection", async () => {
    const server = new TestQenexServer()
    const controller = new AbortController()
    const events: string[] = []
    const following = followSessionStream({
      url: STREAM_URL,
      headers: () => new Headers(),
      signal: controller.signal,
      onEvent: (event) => events.push(`${event.type}:${String(event.data.partId)}`),
      fetch: server.fetch,
    })
    await waitFor(() => server.streams.length === 1)

    server.push({ $eve: "heartbeat" })
    server.commit(fact("content.completed", { partId: "p1" }))
    server.push({ $eve: "position", next: 4 })
    await waitFor(() => events.length === 1)
    server.drop()

    await waitFor(() => server.streams.length === 2)
    expect(server.streams[1]).toBe(`${STREAM_URL}?startIndex=4`)
    server.commit(fact("content.completed", { partId: "p2" }))
    await waitFor(() => events.length === 2)

    controller.abort()
    await following
    expect(events).toEqual(["content.completed:p1", "content.completed:p2"])
  })

  test("takes the stream back at once when the agent ends the lease", async () => {
    const server = new TestQenexServer()
    const controller = new AbortController()
    const following = followSessionStream({
      url: STREAM_URL,
      headers: () => new Headers(),
      signal: controller.signal,
      onEvent: () => {},
      fetch: server.fetch,
    })
    await waitFor(() => server.streams.length === 1)

    server.push({ $eve: "stream.lease-ended" })
    server.drop()
    await waitFor(() => server.streams.length === 2)
    expect(server.streams[1]).toBe(STREAM_URL)

    // A lease end is not a failure: the follower keeps going.
    server.commit(fact("turn.started", { turnId: "t1" }))
    server.push({ $eve: "stream.ended" })
    await following
    controller.abort()
  })

  test("treats a connection that goes silent as dropped", async () => {
    const server = new TestQenexServer()
    const controller = new AbortController()
    const following = followSessionStream({
      url: STREAM_URL,
      headers: () => new Headers(),
      signal: controller.signal,
      onEvent: () => {},
      fetch: server.fetch,
      idleTimeoutMs: 20,
    })

    await waitFor(() => server.streams.length === 2)
    controller.abort()
    await following
  })

  test("gives up on a failure that will not change", async () => {
    const server = new TestQenexServer()
    server.failWith = { status: 403, body: "Forbidden" }
    const following = followSessionStream({
      url: STREAM_URL,
      headers: () => new Headers(),
      signal: new AbortController().signal,
      onEvent: () => {},
      fetch: server.fetch,
    })

    expect((await failureOf(following))?.message).toBe("QENEX returned HTTP 403: Forbidden")
  })
})

describe("classifyLine", () => {
  test("sorts the lines of a session stream", () => {
    expect(classifyLine({ $eve: "position", next: 3 })).toEqual({
      kind: "transport",
      record: { $eve: "position", next: 3 },
    })
    expect(classifyLine({ $eve: "heartbeat" })).toEqual({ kind: "transport", record: { $eve: "heartbeat" } })
    expect(classifyLine({ $eve: "stream.ended" })).toEqual({ kind: "transport", record: { $eve: "stream.ended" } })
    expect(classifyLine({ $eve: "something.new" })).toEqual({ kind: "unknown" })
    expect(classifyLine({ $eve: "position", next: 1.5 })).toEqual({ kind: "unknown" })
    expect(classifyLine({ at: "2026-01-01T00:00:00Z", facts: [{ type: "turn.started" }] })).toEqual({
      kind: "commit",
      facts: [{ type: "turn.started" }],
    })
    expect(classifyLine({ progress: { type: "content.delta" } })).toEqual({
      kind: "progress",
      progress: { type: "content.delta" },
    })
    expect(classifyLine({ facts: [] })).toEqual({ kind: "invalid" })
    expect(classifyLine("text")).toEqual({ kind: "invalid" })
    expect(classifyLine(null)).toEqual({ kind: "invalid" })
  })
})

import { describe, expect, test } from "bun:test"

import type { TranscriptItem } from "../agent/transcript.js"
import { TestPeer, failureOf, settle, spawnPeer } from "../testing/peer.js"
import { AcpClient, type AcpClientOptions, type AcpHost } from "./client.js"
import { formatDiff } from "./normalize.js"

const CWD = process.platform === "win32" ? "C:\\workspace" : "/workspace"
const MAIN = "/workspace/main.ts"
const MAIN_TEXT = "const a = 1\nconst b = 2\n"

interface SetupOptions {
  readonly onLog?: (text: string) => void
  /** Leaves `initialize` unanswered, so the test decides what the agent answers. */
  readonly manualStart?: boolean
  /** Answers `initialize` with this protocol version. */
  readonly protocolVersion?: number
  /** Omits `agentInfo` from the `initialize` result. */
  readonly anonymous?: boolean
  /** Replaces the default file host. */
  readonly host?: AcpHost
  /** Replaces the default spawn. */
  readonly spawn?: AcpClientOptions["spawn"]
}

/** A client for an in-memory agent that initializes, creates one session and answers nothing else. */
function setup(options: SetupOptions = {}) {
  const peer = new TestPeer("ndjson")
  const files = new Map<string, string>([[MAIN, MAIN_TEXT]])
  const host: AcpHost = options.host ?? {
    readTextFile: (path, line, limit) => {
      const text = files.get(path)
      if (text === undefined) throw new Error(`Cannot read ${path}: no such file`)
      if (line === undefined && limit === undefined) return text
      const lines = text.split("\n")
      const from = Math.max(0, (line ?? 1) - 1)
      return lines.slice(from, limit === undefined ? undefined : from + limit).join("\n")
    },
    writeTextFile: (path, content) => {
      files.set(path, content)
    },
  }
  const client = new AcpClient({
    command: "test-agent",
    args: ["--acp"],
    cwd: CWD,
    host,
    clientInfo: { name: "qenex-ide", title: "QENEX IDE", version: "0.1.0" },
    onLog: options.onLog,
    spawn: options.spawn ?? spawnPeer(peer),
  })
  peer.onMessage = (message) => {
    if (message.id === undefined || message.id === null) return
    if (message.method === "initialize" && !options.manualStart) {
      peer.respond(message.id, {
        protocolVersion: options.protocolVersion ?? 1,
        agentCapabilities: { loadSession: true },
        ...(options.anonymous ? {} : { agentInfo: { name: "test-agent", title: "Test Agent", version: "1.2.3" } }),
        authMethods: [{ id: "oauth", name: "Sign in" }],
      })
    } else if (message.method === "session/new") {
      peer.respond(message.id, { sessionId: "sess_1" })
    }
  }
  return { peer, client, files }
}

/** A started client with its one session. */
async function session(options: SetupOptions = {}) {
  const context = setup(options)
  const agentSession = await context.client.newSession()
  return { ...context, session: agentSession }
}

/** Sends a `session/update` notification for the session under test. */
function update(peer: TestPeer, value: unknown): void {
  peer.send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess_1", update: value } })
}

function itemsOf(session: { transcript: { getItems(): readonly TranscriptItem[] } }): readonly TranscriptItem[] {
  return session.transcript.getItems()
}

/** Sends a prompt and returns the id of the `session/prompt` request the client made. */
async function prompting(peer: TestPeer, session: { prompt(text: string): Promise<void> }) {
  const prompt = session.prompt("Explain this file")
  const failure = failureOf(prompt)
  await settle()
  return { prompt, failure, id: peer.request("session/prompt").id! }
}

describe("AcpClient", () => {
  test("initializes with the IDE's capabilities and creates a session", async () => {
    const { peer, client, session: agentSession } = await session()

    expect(peer.request("initialize").params).toEqual({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
      clientInfo: { name: "qenex-ide", title: "QENEX IDE", version: "0.1.0" },
    })
    expect(peer.request("session/new").params).toEqual({ cwd: CWD, mcpServers: [] })
    expect(agentSession.id).toBe("sess_1")
    expect(agentSession.kind).toBe("acp")
    expect(agentSession.label).toBe("Test Agent")
    await client.dispose()
  })

  test("names the session after the command when the agent gives no name", async () => {
    const { client, session: agentSession } = await session({ anonymous: true })
    expect(agentSession.label).toBe("test-agent")
    await client.dispose()
  })

  test("refuses an agent that speaks another protocol version and stops it", async () => {
    const { peer, client } = setup({ protocolVersion: 2 })

    expect((await failureOf(client.newSession()))?.message).toBe(
      "The agent speaks ACP version 2; this IDE speaks version 1",
    )
    expect(peer.inputClosed).toBe(true)
    expect(peer.killed).toBe(0)
    // A client whose start failed stays disposed.
    expect(await failureOf(client.newSession())).toBeInstanceOf(Error)
  })

  test("reports an agent that cannot be started", async () => {
    const peer = new TestPeer("ndjson")
    const { client } = setup({
      manualStart: true,
      spawn: () => ({
        pid: undefined,
        stdout: peer.stdout,
        stderr: peer.stderr,
        stdin: peer.stdin,
        exited: Promise.reject(new Error("spawn test-agent ENOENT")),
        kill: () => {},
        closeInput: () => {},
      }),
    })

    expect((await failureOf(client.newSession()))?.message).toBe("Could not start test-agent: spawn test-agent ENOENT")
  })

  test("reports an agent that exits before it is initialized", async () => {
    const { peer, client } = setup({ manualStart: true })
    const failure = failureOf(client.newSession())
    await settle()
    peer.exit(1)

    expect((await failure)?.message).toBe("test-agent exited before it was initialized")
    expect(peer.inputClosed).toBe(true)
  })

  test("explains that an agent needs authentication", async () => {
    const { peer, client } = setup()
    peer.onMessage = (message) => {
      if (message.id === undefined || message.id === null) return
      if (message.method === "initialize") {
        peer.respond(message.id, { protocolVersion: 1, authMethods: [{ id: "oauth", name: "Sign in" }] })
      } else if (message.method === "session/new") {
        peer.fail(message.id, -32000, "Authentication required")
      }
    }

    expect((await failureOf(client.newSession()))?.message).toBe(
      "The agent requires authentication (Sign in). Authenticate with the agent outside the IDE, then try again.",
    )
    await client.dispose()
  })

  test("reads and writes files for the agent and refuses what it does not offer", async () => {
    const { peer, client, files } = await session()

    peer.send({ jsonrpc: "2.0", id: 20, method: "fs/read_text_file", params: { sessionId: "sess_1", path: MAIN } })
    peer.send({
      jsonrpc: "2.0",
      id: 21,
      method: "fs/read_text_file",
      params: { sessionId: "sess_1", path: MAIN, line: 2, limit: 1 },
    })
    peer.send({
      jsonrpc: "2.0",
      id: 22,
      method: "fs/read_text_file",
      params: { sessionId: "sess_1", path: "/workspace/missing.ts" },
    })
    peer.send({
      jsonrpc: "2.0",
      id: 23,
      method: "fs/write_text_file",
      params: { sessionId: "sess_1", path: "/workspace/new.ts", content: "export {}" },
    })
    peer.send({ jsonrpc: "2.0", id: 24, method: "terminal/create", params: { command: "rm -rf /" } })
    peer.send({
      jsonrpc: "2.0",
      id: 25,
      method: "session/request_permission",
      params: { sessionId: "other", options: [] },
    })
    await settle()

    // Reads are answered after the host has read the file, so the answers are matched by id, not by order.
    const answers = new Map(
      peer.sent
        .filter((message) => typeof message.id === "number" && message.id >= 20)
        .map((message) => [message.id, message]),
    )
    expect([...answers.keys()].sort()).toEqual([20, 21, 22, 23, 24, 25])
    expect(answers.get(20)).toEqual({ jsonrpc: "2.0", id: 20, result: { content: MAIN_TEXT } })
    expect(answers.get(21)).toEqual({ jsonrpc: "2.0", id: 21, result: { content: "const b = 2" } })
    expect(answers.get(22)).toEqual({
      jsonrpc: "2.0",
      id: 22,
      error: {
        code: -32002,
        message: "Cannot read /workspace/missing.ts: no such file",
        data: { path: "/workspace/missing.ts" },
      },
    })
    expect(answers.get(23)).toEqual({ jsonrpc: "2.0", id: 23, result: null })
    expect(answers.get(24)).toEqual({
      jsonrpc: "2.0",
      id: 24,
      error: { code: -32601, message: "Unsupported method terminal/create" },
    })
    expect(answers.get(25)).toEqual({
      jsonrpc: "2.0",
      id: 25,
      error: { code: -32002, message: "Unknown session", data: { sessionId: "other" } },
    })
    expect(files.get("/workspace/new.ts")).toBe("export {}")
    await client.dispose()
  })

  test("stops the agent when it is disposed", async () => {
    const { peer, client } = await session()
    await client.dispose()
    await client.dispose()

    expect(peer.inputClosed).toBe(true)
    expect(peer.killed).toBe(0)
  })

  test("kills an agent that does not exit when its input closes", async () => {
    const { peer, client } = await session()
    peer.exitOnInputClose = false
    await client.dispose()

    expect(peer.killed).toBe(1)
  })
})

describe("AcpAgentSession", () => {
  test("streams a turn into the transcript", async () => {
    const { peer, client, session: agentSession } = await session()
    const { prompt, id } = await prompting(peer, agentSession)

    expect(peer.request("session/prompt").params).toEqual({
      sessionId: "sess_1",
      prompt: [{ type: "text", text: "Explain this file" }],
    })
    expect(agentSession.isBusy()).toBe(true)

    update(peer, {
      sessionUpdate: "plan",
      entries: [
        { content: "Read the file", priority: "high", status: "in_progress" },
        { content: "Summarize", priority: "low", status: "pending" },
      ],
    })
    update(peer, {
      sessionUpdate: "agent_thought_chunk",
      messageId: "m1",
      content: { type: "text", text: "Thinking…" },
    })
    update(peer, { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "It " } })
    update(peer, { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "works." } })
    update(peer, {
      sessionUpdate: "tool_call",
      toolCallId: "c1",
      title: "Read main.ts",
      kind: "read",
      status: "pending",
      rawInput: { path: MAIN },
      locations: [{ path: MAIN, line: 1 }],
    })
    update(peer, {
      sessionUpdate: "tool_call_update",
      toolCallId: "c1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "const a = 1" } }],
    })
    update(peer, {
      sessionUpdate: "notice",
      severity: "warning",
      title: "MCP server unavailable",
      description: "Continuing without it.",
    })
    // Updates with nothing to show: the user's own message, usage, and a tool call for a session the IDE does not have.
    update(peer, {
      sessionUpdate: "user_message_chunk",
      messageId: "u1",
      content: { type: "text", text: "Explain this file" },
    })
    update(peer, { sessionUpdate: "usage_update", used: 10, size: 100 })
    peer.send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "other",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } },
      },
    })
    peer.respond(id, { stopReason: "end_turn" })
    await prompt

    expect(agentSession.isBusy()).toBe(false)
    expect(itemsOf(agentSession)).toEqual([
      { kind: "user", id: "user:1", text: "Explain this file" },
      {
        kind: "plan",
        id: "plan",
        entries: [
          { content: "Read the file", status: "in_progress", priority: "high" },
          { content: "Summarize", status: "pending", priority: "low" },
        ],
      },
      { kind: "assistant", id: "m1", text: "It works.", reasoning: "Thinking…", streaming: false },
      {
        kind: "tool",
        id: "c1",
        title: "Read main.ts",
        toolKind: "read",
        status: "completed",
        detail: MAIN,
        output: "const a = 1",
        locations: [{ path: MAIN, line: 1 }],
      },
      { kind: "notice", id: "notice:1", level: "warning", text: "MCP server unavailable: Continuing without it." },
    ])
    await client.dispose()
  })

  test("shows a tool's diff and keeps the commands and mode the agent announces", async () => {
    const { peer, client, session: agentSession } = await session()
    const { prompt, id } = await prompting(peer, agentSession)

    update(peer, {
      sessionUpdate: "available_commands_update",
      availableCommands: [{ name: "review", description: "Review the diff", input: { hint: "path" } }],
    })
    update(peer, { sessionUpdate: "current_mode_update", currentModeId: "plan" })
    update(peer, {
      sessionUpdate: "tool_call",
      toolCallId: "c2",
      title: "Edit main.ts",
      kind: "edit",
      status: "in_progress",
      content: [
        { type: "diff", path: MAIN, oldText: "const a = 1\nconst b = 2\n", newText: "const a = 1\nconst b = 3\n" },
      ],
    })
    peer.respond(id, { stopReason: "end_turn" })
    await prompt

    expect(agentSession.commands).toEqual([{ name: "review", description: "Review the diff", hint: "path" }])
    expect(agentSession.modeId).toBe("plan")
    expect(itemsOf(agentSession).at(-1)).toMatchObject({
      kind: "tool",
      id: "c2",
      status: "in_progress",
      output: `--- ${MAIN}\n+++ ${MAIN}\n const a = 1\n-const b = 2\n+const b = 3\n `,
    })
    await client.dispose()
  })

  test("answers a permission request with the option the user picked", async () => {
    const { peer, client, session: agentSession } = await session()
    const { prompt, id } = await prompting(peer, agentSession)

    peer.send({
      jsonrpc: "2.0",
      id: 30,
      method: "session/request_permission",
      params: {
        sessionId: "sess_1",
        toolCall: { toolCallId: "c1", title: "Delete main.ts", kind: "delete", rawInput: { path: MAIN } },
        options: [
          { optionId: "allow", name: "Allow once", kind: "allow_once" },
          { optionId: "deny", name: "Reject", kind: "reject_once" },
          { optionId: "other", name: "Something else", kind: "weird" },
        ],
      },
    })
    await settle()

    expect(itemsOf(agentSession).at(-2)).toMatchObject({
      kind: "tool",
      id: "c1",
      title: "Delete main.ts",
      toolKind: "delete",
    })
    expect(itemsOf(agentSession).at(-1)).toEqual({
      kind: "permission",
      id: "permission:1",
      title: "Delete main.ts",
      detail: MAIN,
      status: "pending",
      options: [
        { id: "allow", label: "Allow once", kind: "allow_once" },
        { id: "deny", label: "Reject", kind: "reject_once" },
        { id: "other", label: "Something else", kind: "other" },
      ],
    })

    await agentSession.respond("permission:1", "allow")
    expect(peer.sent.at(-1)).toEqual({
      jsonrpc: "2.0",
      id: 30,
      result: { outcome: { outcome: "selected", optionId: "allow" } },
    })
    expect(itemsOf(agentSession).at(-1)).toMatchObject({ status: "resolved", selectedOptionId: "allow" })

    peer.respond(id, { stopReason: "end_turn" })
    await prompt

    const answered = "That permission request is no longer waiting for an answer"
    expect((await failureOf(agentSession.respond("permission:1", "allow")))?.message).toBe(answered)
    expect((await failureOf(agentSession.respond("permission:9", "allow")))?.message).toBe(answered)
    expect((await failureOf(agentSession.respond("permission:1", "unknown-option")))?.message).toBe(answered)
    await client.dispose()
  })

  test("cancels a turn: answers pending permissions and waits for the agent", async () => {
    const { peer, client, session: agentSession } = await session()
    const { prompt, id } = await prompting(peer, agentSession)

    peer.send({
      jsonrpc: "2.0",
      id: 31,
      method: "session/request_permission",
      params: {
        sessionId: "sess_1",
        toolCall: { toolCallId: "c1" },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      },
    })
    await settle()

    await agentSession.cancel()
    expect(peer.notifications("session/cancel")[0]?.params).toEqual({ sessionId: "sess_1" })
    expect(peer.sent.at(-1)).toEqual({ jsonrpc: "2.0", id: 31, result: { outcome: { outcome: "cancelled" } } })
    expect(itemsOf(agentSession).at(-1)).toMatchObject({
      kind: "permission",
      title: "The agent asks for permission",
      status: "cancelled",
    })
    // The turn is not over until the agent says so.
    expect(agentSession.isBusy()).toBe(true)

    peer.respond(id, { stopReason: "cancelled" })
    await prompt
    expect(agentSession.isBusy()).toBe(false)
    await client.dispose()
  })

  test("cancels a permission request the agent never sent options for", async () => {
    const { peer, client, session: agentSession } = await session()
    const { prompt, id } = await prompting(peer, agentSession)

    peer.send({
      jsonrpc: "2.0",
      id: 32,
      method: "session/request_permission",
      params: { sessionId: "sess_1", toolCall: { toolCallId: "c1" }, options: [] },
    })
    await settle()
    expect(peer.sent.at(-1)).toEqual({ jsonrpc: "2.0", id: 32, result: { outcome: { outcome: "cancelled" } } })

    peer.respond(id, { stopReason: "end_turn" })
    await prompt
    await client.dispose()
  })

  test("notices why the agent stopped when it did not finish the turn", async () => {
    const { peer, client, session: agentSession } = await session()
    const { prompt, id } = await prompting(peer, agentSession)
    peer.respond(id, { stopReason: "refusal" })
    await prompt

    expect(itemsOf(agentSession).at(-1)).toEqual({
      kind: "notice",
      id: "notice:1",
      level: "warning",
      text: "The agent declined to answer this message.",
    })
    await client.dispose()
  })

  test("rejects the prompt when the agent fails it", async () => {
    const { peer, client, session: agentSession } = await session()
    const { failure, id } = await prompting(peer, agentSession)
    update(peer, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Partial" } })
    peer.fail(id, -32603, "Model unavailable")

    expect((await failure)?.message).toBe("Model unavailable")
    expect(agentSession.isBusy()).toBe(false)
    // The partial answer is still shown, finished.
    expect(itemsOf(agentSession).at(-1)).toEqual({
      kind: "assistant",
      id: "turn:1",
      text: "Partial",
      reasoning: "",
      streaming: false,
    })
    await client.dispose()
  })

  test("refuses a second prompt while one is running", async () => {
    const { peer, client, session: agentSession } = await session()
    const { prompt, id } = await prompting(peer, agentSession)

    expect((await failureOf(agentSession.prompt("And this?")))?.message).toBe(
      "The agent is still working on the previous message",
    )
    expect(peer.requests("session/prompt")).toHaveLength(1)

    peer.respond(id, { stopReason: "end_turn" })
    await prompt
    await client.dispose()
  })

  test("fails the prompt when the agent exits", async () => {
    const { peer, client, session: agentSession } = await session()
    const { failure } = await prompting(peer, agentSession)
    peer.exit(1)

    expect((await failure)?.message).toBe("The agent stopped: peer closed the stream")
    expect(agentSession.isBusy()).toBe(false)
    expect((await failureOf(agentSession.prompt("Still there?")))?.message).toBe("The agent session has ended")
    await client.dispose()
  })

  test("disposing the session stops the agent and fails the pending prompt", async () => {
    const { peer, client, session: agentSession } = await session()
    const { failure } = await prompting(peer, agentSession)
    await agentSession.dispose()

    expect((await failure)?.message).toBe("The agent stopped: the session was closed")
    expect(peer.inputClosed).toBe(true)
    await agentSession.dispose()
    await client.dispose()
  })
})

describe("formatDiff", () => {
  test("keeps three lines of context around the change", () => {
    const before = ["a", "b", "c", "d", "e", "f", "g", "h"].join("\n")
    const after = ["a", "b", "c", "X", "e", "f", "g", "h"].join("\n")
    expect(formatDiff("/p", before, after)).toBe("--- /p\n+++ /p\n a\n b\n c\n-d\n+X\n e\n f\n g")
  })

  test("shows a new file as added lines and an emptied file as removed lines", () => {
    expect(formatDiff("/new", "", "one\ntwo")).toBe("--- /new\n+++ /new\n+one\n+two")
    expect(formatDiff("/old", "one\ntwo", "")).toBe("--- /old\n+++ /old\n-one\n-two")
  })

  test("shows an unchanged file as nothing but its header", () => {
    expect(formatDiff("/same", "one\ntwo", "one\ntwo")).toBe("--- /same\n+++ /same\n one\n two")
  })
})

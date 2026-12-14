/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 QENEX LTD
 */

/**
 * The ACP agent: an Agent Client Protocol server whose agent is the QENEX `/eve/v1` HTTP API.
 *
 * One ACP session is one Eve session. A prompt is one Eve delivery; the events the agent
 * streams for the turn become `session/update` notifications, and an interaction the agent
 * opens becomes a `session/request_permission` request.
 */

import { randomUUID } from "node:crypto"
import { agent, type AgentContext } from "@agentclientprotocol/sdk"
import type * as schema from "@agentclientprotocol/sdk"
import { errorMessage, readArray, readRecord, readString, type JsonRecord } from "../json.js"
import { QenexClient } from "../eve/client.js"
import { followSessionStream } from "../eve/stream.js"
import type { EveAnswer, EveDeliveryOutcome, EveEvent } from "../eve/protocol.js"

export interface EveAcpOptions {
  /** Base URL of the agent, for example `http://127.0.0.1:3001`. */
  readonly baseUrl: string
  readonly username?: string
  readonly password?: string
  readonly token?: string
  readonly label?: string
  readonly version: string
  readonly onLog?: (text: string) => void
  /** How long the session stream may be silent before it is retried. */
  readonly idleTimeoutMs?: number
}

interface PendingTurn {
  readonly done: Promise<schema.StopReason>
  readonly settle: (stop: schema.StopReason) => void
  readonly fail: (error: unknown) => void
  readonly cleanup: () => void
  deliveryId?: string
  turnId?: string
}

interface DeliveryFacts {
  turnId?: string
  settled?: { outcome: EveDeliveryOutcome; reason?: string }
}

interface EndedTurn {
  outcome: string
  error?: string
}

interface PermissionChoice {
  readonly id: string
  readonly label: string
  readonly kind: schema.PermissionOption["kind"]
}

/** How many deliveries and turns are remembered, so an event can arrive before its request returns. */
const RECENT_FACTS = 32

function remember<K, V>(facts: Map<K, V>, key: K, value: V): void {
  facts.delete(key)
  facts.set(key, value)
  while (facts.size > RECENT_FACTS) facts.delete(facts.keys().next().value!)
}

/** One ACP session, and the Eve session it drives. */
class EveSession {
  private readonly client: QenexClient
  private readonly acp: AgentContext
  private readonly log: (text: string) => void
  private readonly idleTimeoutMs: number | undefined
  private readonly stream = new AbortController()
  private inbox: string | undefined
  private pending: PendingTurn | null = null
  private turnId: string | undefined
  private failure: string | undefined
  private disposed = false
  private readonly deliveries = new Map<string, DeliveryFacts>()
  private readonly endedTurns = new Map<string, EndedTurn>()
  private readonly answers = new Set<string>()
  private readonly seenParts = new Set<string>()
  private queue: Promise<void> = Promise.resolve()

  private constructor(
    readonly id: string,
    private readonly eveId: string,
    client: QenexClient,
    options: EveAcpOptions,
    acp: AgentContext,
  ) {
    this.client = client
    this.acp = acp
    this.log = options.onLog ?? (() => {})
    this.idleTimeoutMs = options.idleTimeoutMs
    void this.follow()
  }

  /** Creates the Eve session and starts following its events. */
  static async open(options: EveAcpOptions, acp: AgentContext): Promise<EveSession> {
    const client = new QenexClient({
      baseUrl: options.baseUrl,
      username: options.username,
      password: options.password,
      token: options.token,
      onLog: options.onLog,
    })
    const accepted = await client.createSession()
    const session = new EveSession(`acp_${randomUUID()}`, accepted.sessionId, client, options, acp)
    session.inbox = accepted.inbox
    return session
  }

  /** Sends one message and waits until the turn it starts ends. */
  async prompt(text: string, signal: AbortSignal): Promise<schema.PromptResponse> {
    if (this.disposed) throw new Error("The session has ended")
    if (this.failure !== undefined) throw new Error(this.failure)
    if (this.pending !== null) throw new Error("The agent is still working on the previous message")

    const pending = this.newPending(signal)
    try {
      const accepted = await this.client.send(this.eveId, text, this.inbox, signal)
      this.inbox = accepted.inbox
      this.linkDelivery(pending, accepted.deliveryId)
    } catch (error) {
      this.failTurn(pending, error)
    }
    try {
      return { stopReason: await pending.done }
    } catch (error) {
      this.sendText(`Error: ${errorMessage(error)}`)
      return { stopReason: "end_turn" }
    }
  }

  async cancel(): Promise<void> {
    if (this.disposed || this.failure !== undefined) return
    await this.client.cancel(this.eveId, this.turnId, this.stream.signal).catch((error: unknown) => {
      this.log(`cancelling the turn failed: ${errorMessage(error)}`)
    })
  }

  async close(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.stream.abort()
    const pending = this.pending
    this.pending = null
    if (pending !== null) {
      pending.cleanup()
      pending.fail(new Error("The session was closed"))
    }
    await this.client.end(this.eveId).catch((error: unknown) => {
      this.log(`ending the session failed: ${errorMessage(error)}`)
    })
  }

  // ---------------------------------------------------------------- events

  private handleEvent(event: EveEvent): void {
    if (this.disposed) return
    const data = event.data
    switch (event.type) {
      case "content.delta": {
        const partId = readString(data.partId)
        const delta = readString(data.delta)
        if (partId === undefined || delta === undefined || delta === "") return
        this.seenParts.add(partId)
        if (isReasoning(data)) this.sendThought(delta)
        else this.sendText(delta)
        return
      }
      case "content.completed": {
        const partId = readString(data.partId)
        if (partId === undefined) return
        const value = finalText(data)
        if (value !== undefined && !this.seenParts.has(partId)) {
          if (isReasoning(data, true)) this.sendThought(value)
          else this.sendText(value)
        }
        this.seenParts.delete(partId)
        return
      }
      case "call.requested": {
        const callId = readString(data.callId)
        if (callId === undefined) return
        const capability = readRecord(data.capability)
        const name = readString(capability?.name) ?? "tool"
        const rawInput = "input" in data ? data.input : readString(readRecord(data.inputRef)?.preview)
        this.update({
          sessionUpdate: "tool_call",
          toolCallId: callId,
          title: readString(capability?.label) ?? name,
          kind: toolKindForName(name),
          status: "pending",
          rawInput,
        })
        return
      }
      case "call.started": {
        const callId = readString(data.callId)
        if (callId !== undefined) {
          this.update({ sessionUpdate: "tool_call_update", toolCallId: callId, status: "in_progress" })
        }
        return
      }
      case "call.progress": {
        const callId = readString(data.callId)
        const output = toolOutputText(data.output)
        if (callId !== undefined && output !== "") {
          this.update({
            sessionUpdate: "tool_call_update",
            toolCallId: callId,
            content: [{ type: "content", content: { type: "text", text: output } }],
          })
        }
        return
      }
      case "call.settled": {
        const callId = readString(data.callId)
        if (callId === undefined) return
        const completed = readString(data.outcome) === "completed"
        const output =
          "output" in data ? toolOutputText(data.output) : (readString(readRecord(data.outputRef)?.preview) ?? "")
        const failure = completed ? undefined : (errorText(data.error) ?? readString(data.reason))
        const rawOutput = [output, failure ?? ""].filter((part) => part !== "").join("\n")
        this.update({
          sessionUpdate: "tool_call_update",
          toolCallId: callId,
          status: completed ? "completed" : "failed",
          ...(output === "" ? {} : { content: [{ type: "content", content: { type: "text", text: output } }] }),
          ...(rawOutput === "" ? {} : { rawOutput }),
        })
        return
      }
      case "interaction.opened":
        void this.ask(data)
        return
      case "turn.started": {
        const turnId = readString(data.turnId)
        if (turnId === undefined) return
        this.turnId = turnId
        const deliveryId = readString(readRecord(data.cause)?.deliveryId)
        if (deliveryId !== undefined) this.linkTurn(deliveryId, turnId)
        return
      }
      case "turn.settled": {
        const turnId = readString(data.turnId)
        if (turnId === undefined) return
        if (this.turnId === turnId) this.turnId = undefined
        const ended: EndedTurn = { outcome: readString(data.outcome) ?? "completed", error: errorText(data.error) }
        remember(this.endedTurns, turnId, ended)
        const pending = this.pending
        if (pending !== null && pending.turnId === turnId) this.endWith(pending, ended)
        return
      }
      case "delivery.consumed": {
        const deliveryId = readString(data.deliveryId)
        const turnId = readString(data.turnId)
        if (deliveryId !== undefined && turnId !== undefined) this.linkTurn(deliveryId, turnId)
        return
      }
      case "delivery.settled": {
        const deliveryId = readString(data.deliveryId)
        if (deliveryId === undefined) return
        const outcome = readString(data.outcome)
        const settled = {
          outcome: isDeliveryOutcome(outcome) ? outcome : ("failed" as const),
          reason: readString(data.reason),
        }
        this.deliveryFacts(deliveryId).settled = settled
        const pending = this.pending
        if (pending !== null && pending.deliveryId === deliveryId) this.settleDelivery(pending, settled)
        else if (
          this.answers.delete(deliveryId) &&
          settled.outcome !== "handled" &&
          settled.outcome !== "awaiting-input"
        ) {
          this.log(`the agent ${settled.outcome} an answer${settled.reason === undefined ? "" : `: ${settled.reason}`}`)
        }
        return
      }
      case "session.ended": {
        const detail = errorText(data.error)
        this.fail(detail === undefined ? "The agent ended the session." : `The agent ended the session: ${detail}`)
        return
      }
      case "model.retried": {
        const detail = errorText(data.error)
        if (detail !== undefined) this.log(`the model request failed: ${detail}; retrying`)
        return
      }
      default:
        return
    }
  }

  private async ask(data: JsonRecord): Promise<void> {
    const interactionId = readString(data.interactionId)
    if (interactionId === undefined) return
    const request = readRecord(data.request)
    const title = readString(request?.title) ?? readString(request?.prompt) ?? "The agent asks for permission"
    const choices = permissionOptions(readArray(request?.options))
    const options: schema.PermissionOption[] =
      choices.length > 0
        ? choices.map((choice) => ({ optionId: choice.id, name: choice.label, kind: choice.kind }))
        : [{ optionId: "", name: "Dismiss", kind: "reject_once" }]
    let optionId = ""
    try {
      const response = await this.acp.request("session/request_permission", {
        sessionId: this.id,
        toolCall: { toolCallId: interactionId, title, kind: "other", status: "pending" },
        options,
      })
      const outcome = readRecord(readRecord(response)?.outcome)
      if (readString(outcome?.outcome) === "selected") optionId = readString(outcome?.optionId) ?? ""
    } catch (error) {
      this.log(`a permission request failed: ${errorMessage(error)}`)
    }
    const answer: EveAnswer = optionId === "" ? { interactionId } : { interactionId, optionId }
    try {
      const accepted = await this.client.respond(this.eveId, [answer], this.inbox, this.stream.signal)
      this.inbox = accepted.inbox
      this.answers.add(accepted.deliveryId)
      while (this.answers.size > RECENT_FACTS) this.answers.delete(this.answers.values().next().value!)
    } catch (error) {
      this.log(`an answer could not be sent: ${errorMessage(error)}`)
    }
  }

  // ---------------------------------------------------------------- turns

  private newPending(signal: AbortSignal): PendingTurn {
    let settle!: (stop: schema.StopReason) => void
    let fail!: (error: unknown) => void
    const done = new Promise<schema.StopReason>((resolve, reject) => {
      settle = resolve
      fail = reject
    })
    let pending!: PendingTurn
    const onAbort = () => {
      void this.cancel()
      if (this.pending === pending) {
        this.pending = null
        pending.cleanup()
        pending.settle("cancelled")
      }
    }
    pending = {
      done,
      settle,
      fail,
      cleanup: () => signal.removeEventListener("abort", onAbort),
    }
    signal.addEventListener("abort", onAbort, { once: true })
    this.pending = pending
    return pending
  }

  private endTurn(pending: PendingTurn, stop: schema.StopReason): boolean {
    if (this.pending !== pending) return false
    this.pending = null
    pending.cleanup()
    pending.settle(stop)
    return true
  }

  private failTurn(pending: PendingTurn, error: unknown): boolean {
    if (this.pending !== pending) return false
    this.pending = null
    pending.cleanup()
    pending.fail(error)
    return true
  }

  private linkDelivery(pending: PendingTurn, deliveryId: string): void {
    if (this.pending !== pending) return
    pending.deliveryId = deliveryId
    const facts = this.deliveries.get(deliveryId)
    pending.turnId = facts?.turnId
    const ended = pending.turnId === undefined ? undefined : this.endedTurns.get(pending.turnId)
    if (ended !== undefined) this.endWith(pending, ended)
    else if (facts?.settled !== undefined) this.settleDelivery(pending, facts.settled)
  }

  private linkTurn(deliveryId: string, turnId: string): void {
    this.deliveryFacts(deliveryId).turnId = turnId
    const pending = this.pending
    if (pending === null || pending.deliveryId !== deliveryId) return
    pending.turnId = turnId
    const ended = this.endedTurns.get(turnId)
    if (ended !== undefined) this.endWith(pending, ended)
  }

  private endWith(pending: PendingTurn, ended: EndedTurn): void {
    if (ended.outcome === "failed") {
      this.failTurn(pending, new Error(ended.error ?? "The agent's turn failed"))
      return
    }
    this.endTurn(pending, ended.outcome === "cancelled" ? "cancelled" : "end_turn")
  }

  private settleDelivery(pending: PendingTurn, settled: { outcome: EveDeliveryOutcome; reason?: string }): void {
    switch (settled.outcome) {
      case "handled":
      case "applied":
        this.endTurn(pending, "end_turn")
        return
      case "awaiting-input":
        return
      default:
        this.failTurn(pending, new Error(settled.reason ?? `The agent ${settled.outcome} the message.`))
    }
  }

  private deliveryFacts(deliveryId: string): DeliveryFacts {
    let facts = this.deliveries.get(deliveryId)
    if (facts === undefined) {
      facts = {}
      remember(this.deliveries, deliveryId, facts)
    }
    return facts
  }

  // ---------------------------------------------------------------- transport

  private async follow(): Promise<void> {
    try {
      await followSessionStream({
        url: this.client.streamUrl(this.eveId),
        headers: () => this.client.headers(),
        signal: this.stream.signal,
        onEvent: (event) => this.handleEvent(event),
        onLog: this.log,
        idleTimeoutMs: this.idleTimeoutMs,
      })
    } catch (error) {
      if (!this.disposed) this.fail(`The connection to the agent ended: ${errorMessage(error)}`)
    }
  }

  private fail(message: string): void {
    if (this.failure !== undefined) return
    this.failure = message
    this.sendText(`Error: ${message}`)
    const pending = this.pending
    this.pending = null
    if (pending !== null) {
      pending.cleanup()
      pending.fail(new Error(message))
    }
  }

  private sendText(text: string): void {
    this.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
  }

  private sendThought(text: string): void {
    this.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } })
  }

  private update(update: schema.SessionUpdate): void {
    this.queue = this.queue
      .then(() => this.acp.notify("session/update", { sessionId: this.id, update }))
      .catch((error: unknown) => this.log(`an update could not be sent: ${errorMessage(error)}`))
  }
}

/** The ACP agent an ACP server connects to. */
export function createEveAcpAgent(options: EveAcpOptions) {
  const sessions = new Map<string, EveSession>()
  const app = agent({ name: "qenex-eve" })

  app.onRequest("initialize", async (): Promise<schema.InitializeResponse> => {
    return {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        sessionCapabilities: { close: {} },
      },
      authMethods: [],
      agentInfo: { name: "qenex-eve", title: "QENEX Eve", version: options.version },
    }
  })

  app.onRequest("session/new", async ({ client }): Promise<schema.NewSessionResponse> => {
    const session = await EveSession.open(options, client)
    sessions.set(session.id, session)
    return { sessionId: session.id }
  })

  app.onRequest("session/prompt", async ({ params, signal }): Promise<schema.PromptResponse> => {
    const session = sessions.get(params.sessionId)
    if (!session) throw new Error(`Unknown session: ${params.sessionId}`)
    return await session.prompt(collectPromptText(params.prompt), signal)
  })

  app.onNotification("session/cancel", async ({ params }) => {
    const session = sessions.get(params.sessionId)
    if (session) await session.cancel()
  })

  app.onRequest("session/close", async ({ params }) => {
    const session = sessions.get(params.sessionId)
    if (!session) return
    sessions.delete(params.sessionId)
    await session.close()
  })

  const shutdown = async (): Promise<void> => {
    await Promise.all([...sessions.values()].map((session) => session.close()))
    sessions.clear()
  }

  return { app, sessions, shutdown }
}

function collectPromptText(blocks: readonly schema.ContentBlock[] | undefined): string {
  if (!blocks || blocks.length === 0) return ""
  return blocks
    .map((block) => {
      if (block.type === "text") return block.text
      if (block.type === "resource_link") return `[resource: ${block.uri}]`
      if (block.type === "resource") {
        const resource = block.resource
        if (resource && "text" in resource) return resource.text
        return `[resource: ${resource && "uri" in resource ? resource.uri : "unknown"}]`
      }
      return ""
    })
    .filter((text) => text.length > 0)
    .join("\n")
}

const DELIVERY_OUTCOMES: readonly EveDeliveryOutcome[] = [
  "handled",
  "awaiting-input",
  "applied",
  "ignored",
  "refused",
  "failed",
]

function isDeliveryOutcome(value: string | undefined): value is EveDeliveryOutcome {
  return value !== undefined && (DELIVERY_OUTCOMES as readonly string[]).includes(value)
}

/** Whether a content part is the agent's reasoning or narration rather than its reply. */
function isReasoning(data: JsonRecord, completed = false): boolean {
  const kind = readString(data.kind)
  if (kind === "reasoning" || kind === "thought") return true
  return completed && readString(data.phase) !== "reply"
}

/** The finished text of a content part: its value, else the preview or fallback of a referenced value. */
function finalText(data: JsonRecord): string | undefined {
  if (typeof data.value === "string") return data.value
  return readString(readRecord(data.valueRef)?.preview) ?? readString(data.fallbackText)
}

function errorText(value: unknown): string | undefined {
  const error = readRecord(value)
  const message = readString(error?.message)
  if (message === undefined) return undefined
  const hint = readString(error?.hint)
  return hint === undefined ? message : `${message} (${hint})`
}

const TOOL_KIND_PATTERNS: readonly (readonly [RegExp, schema.ToolKind])[] = [
  [/(^|[^a-z])(read|cat|view|open|list|ls|glob)([^a-z]|$)/, "read"],
  [/(edit|write|patch|replace|create|delete|remove|move|rename|insert|apply)/, "edit"],
  [/(bash|shell|exec|run|command|terminal|process|spawn)/, "execute"],
  [/(search|grep|find|lookup|query)/, "search"],
  [/(fetch|http|web|browse|download|url|curl)/, "fetch"],
  [/(think|reason|plan|consider)/, "think"],
]

function toolKindForName(name: string): schema.ToolKind {
  const lower = name.toLowerCase()
  for (const [pattern, kind] of TOOL_KIND_PATTERNS) {
    if (pattern.test(lower)) return kind
  }
  return "other"
}

/** Tool output as text: a string as it is, anything else as compact JSON. */
function toolOutputText(value: unknown, limit = 4000): string {
  if (typeof value === "string") return value.length > limit ? `${value.slice(0, limit)}…` : value
  if (value === undefined || value === null) return ""
  const text = JSON.stringify(value)
  return text === undefined ? "" : text.length > limit ? `${text.slice(0, limit)}…` : text
}

function permissionOptions(value: readonly unknown[] | undefined): PermissionChoice[] {
  return (value ?? []).flatMap((entry) => {
    const option = readRecord(entry)
    const id = readString(option?.id)
    if (option === undefined || id === undefined) return []
    return [{ id, label: readString(option.label) ?? id, kind: permissionKind(option) }]
  })
}

/** Whether an option allows or rejects, read from its id, label and style. */
function permissionKind(option: JsonRecord): schema.PermissionOption["kind"] {
  const text = `${readString(option.id) ?? ""} ${readString(option.label) ?? ""}`.toLowerCase()
  const rejects =
    /(deny|reject|decline|disallow|refuse|\bno\b|cancel)/.test(text) || readString(option.style) === "danger"
  if (/always|forever|remember/.test(text)) return rejects ? "reject_always" : "allow_always"
  return rejects ? "reject_once" : "allow_once"
}

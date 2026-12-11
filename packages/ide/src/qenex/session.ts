/**
 * One QENEX session: a conversation with the agent, reduced to the shared transcript.
 *
 * The session owns one long-lived stream of the agent's events. A message is posted to the
 * agent, and the turn it starts is followed on the stream: text and tool calls stream in,
 * an interaction pauses the turn until the user answers, and the turn ends with a
 * `turn.settled` event.
 */

import { summarizeToolInput, toolKindForName, toolOutputText } from "../agent/summary.js"
import {
  Transcript,
  addNotice,
  addPermissionRequest,
  appendAssistantChunk,
  appendUserMessage,
  cancelPendingPermissions,
  finishAssistantMessage,
  finishStreamingMessages,
  resolvePermissionRequest,
  upsertToolCall,
  type AgentSession,
  type Notice,
  type PermissionOption,
  type PermissionOptionKind,
} from "../agent/transcript.js"
import { errorMessage, readArray, readNumber, readRecord, readString, type JsonRecord } from "../json.js"
import type { QenexClient } from "./client.js"
import type { EveAnswer, EveDeliveryOutcome, EveEvent, QenexAccepted } from "./protocol.js"
import { followSessionStream } from "./stream.js"

export interface QenexAgentSessionOptions {
  readonly client: QenexClient
  readonly label?: string
  readonly onLog?: (text: string) => void
}

interface PendingTurn {
  /** The delivery the user's message was accepted as, once the agent names it. */
  deliveryId?: string
  /** The turn the delivery started, once the agent names it. */
  turnId?: string
  readonly resolve: () => void
  readonly reject: (error: unknown) => void
}

interface SettledDelivery {
  readonly outcome: EveDeliveryOutcome
  readonly reason?: string
}

interface EndedTurn {
  readonly outcome: string
  readonly error?: string
}

/** What the agent has said so far about one delivery. */
interface DeliveryFacts {
  turnId?: string
  settled?: SettledDelivery
}

/** The option shown for an interaction that offers none; answering it sends no choice. */
const DISMISS_OPTION: PermissionOption = { id: "", label: "Dismiss", kind: "other" }

/**
 * How many deliveries and turns are remembered. The agent can commit a delivery's events
 * before the request that started it has returned, so its facts are kept until the request
 * has caught up.
 */
const RECENT_FACTS = 32

/** Remembers a fact, dropping the oldest once the bound is reached. */
function remember<K, V>(facts: Map<K, V>, key: K, value: V): void {
  facts.delete(key)
  facts.set(key, value)
  while (facts.size > RECENT_FACTS) facts.delete(facts.keys().next().value!)
}

export class QenexAgentSession implements AgentSession {
  readonly id: string
  readonly kind = "qenex" as const
  readonly label: string
  readonly transcript = new Transcript()

  private readonly client: QenexClient
  private readonly onLog: ((text: string) => void) | undefined
  private readonly stream = new AbortController()
  private inbox: string | undefined
  private pending: PendingTurn | null = null
  /** The turn the agent is running, if any. */
  private turnId: string | undefined
  /** Set when the session can no longer be used: the stream failed or the agent ended it. */
  private failure: string | undefined
  private disposed = false
  private turnCount = 0
  private noticeCount = 0
  private readonly deliveries = new Map<string, DeliveryFacts>()
  private readonly endedTurns = new Map<string, EndedTurn>()
  /** The deliveries that carried the user's answers, to report one the agent refuses. */
  private readonly answers = new Set<string>()

  private constructor(options: QenexAgentSessionOptions, accepted: QenexAccepted) {
    this.id = accepted.sessionId
    this.client = options.client
    this.label = options.label ?? "QENEX"
    this.onLog = options.onLog
    this.inbox = accepted.inbox
    void this.follow()
  }

  /** Creates a session on the agent and starts following its events. */
  static async open(options: QenexAgentSessionOptions): Promise<QenexAgentSession> {
    const accepted = await options.client.createSession()
    return new QenexAgentSession(options, accepted)
  }

  isBusy(): boolean {
    return this.pending !== null
  }

  async prompt(text: string): Promise<void> {
    if (this.disposed) throw new Error("The agent session has ended")
    if (this.failure !== undefined) throw new Error(this.failure)
    if (this.pending) throw new Error("The agent is still working on the previous message")

    const number = ++this.turnCount
    this.transcript.update((items) => appendUserMessage(items, `user:${number}`, text))
    // The turn exists from here on, so the agent's events are matched to it whether they
    // arrive before or after the send is accepted.
    let pending!: PendingTurn
    const finished = new Promise<void>((resolve, reject) => {
      pending = { resolve, reject }
    })
    this.pending = pending
    try {
      const accepted = await this.client.send(this.id, text, this.inbox, this.stream.signal)
      this.inbox = accepted.inbox
      this.linkDelivery(pending, accepted.deliveryId)
    } catch (error) {
      if (this.endTurn(pending)) pending.reject(error)
    }
    return await finished
  }

  async respond(permissionId: string, optionId: string): Promise<void> {
    const request = this.transcript.getItems().find((item) => item.id === permissionId)
    if (
      this.disposed ||
      this.failure !== undefined ||
      request?.kind !== "permission" ||
      request.status !== "pending" ||
      !request.options.some((option) => option.id === optionId)
    ) {
      throw new Error("That permission request is no longer waiting for an answer")
    }
    const answer: EveAnswer =
      optionId === DISMISS_OPTION.id ? { interactionId: permissionId } : { interactionId: permissionId, optionId }
    const accepted = await this.client.respond(this.id, [answer], this.inbox, this.stream.signal)
    this.inbox = accepted.inbox
    this.rememberAnswer(accepted.deliveryId)
    this.transcript.update((items) => resolvePermissionRequest(items, permissionId, { optionId }))
  }

  async cancel(): Promise<void> {
    if (this.disposed || this.failure !== undefined) return
    await this.client.cancel(this.id, this.turnId, this.stream.signal)
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.stream.abort()
    const pending = this.pending
    this.pending = null
    pending?.reject(new Error("The agent session has ended"))
    await this.client
      .end(this.id)
      .catch((error: unknown) => this.onLog?.(`ending the session failed: ${errorMessage(error)}`))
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
        const chunk = isReasoning(data) ? { reasoning: delta } : { text: delta }
        this.transcript.update((items) => appendAssistantChunk(items, partId, chunk))
        return
      }
      case "content.completed":
        this.completeContent(data)
        return
      case "call.requested":
        this.requestCall(data)
        return
      case "call.started": {
        const callId = readString(data.callId)
        if (callId !== undefined)
          this.transcript.update((items) => upsertToolCall(items, callId, { status: "in_progress" }))
        return
      }
      case "call.progress": {
        const callId = readString(data.callId)
        if (callId !== undefined) {
          this.transcript.update((items) => upsertToolCall(items, callId, { output: toolOutputText(data.output) }))
        }
        return
      }
      case "call.settled":
        this.settleCall(data)
        return
      case "interaction.opened":
        this.openInteraction(data)
        return
      case "interaction.settled": {
        const interactionId = readString(data.interactionId)
        if (interactionId === undefined) return
        const accepted = readString(data.outcome) === "accepted"
        this.transcript.update((items) =>
          items.map((item) =>
            item.id === interactionId && item.kind === "permission" && item.status === "pending"
              ? { ...item, status: accepted ? "resolved" : "cancelled" }
              : item,
          ),
        )
        return
      }
      case "turn.started": {
        const turnId = readString(data.turnId)
        if (turnId === undefined) return
        this.turnId = turnId
        const deliveryId = readString(readRecord(data.cause)?.deliveryId)
        if (deliveryId !== undefined) this.linkTurn(deliveryId, turnId)
        return
      }
      case "turn.settled":
        this.settleTurn(data)
        return
      case "delivery.consumed": {
        const deliveryId = readString(data.deliveryId)
        const turnId = readString(data.turnId)
        if (deliveryId !== undefined && turnId !== undefined) this.linkTurn(deliveryId, turnId)
        return
      }
      case "delivery.settled":
        this.settleDeliveryEvent(data)
        return
      case "session.ended": {
        const error = errorText(data.error)
        this.fail(error === undefined ? "The agent ended the session." : `The agent ended the session: ${error}`)
        return
      }
      case "model.retried": {
        const error = errorText(data.error)
        if (error === undefined) return
        const attempt = readNumber(data.attempt)
        this.notify(
          `The model request failed${attempt === undefined ? "" : ` (attempt ${attempt + 1})`}: ${error}. Retrying.`,
          "warning",
        )
        return
      }
      default:
        // Model runs, tasks, sub-agents, context changes and usage have nothing to show here.
        return
    }
  }

  private completeContent(data: JsonRecord): void {
    const partId = readString(data.partId)
    if (partId === undefined) return
    const reasoning = isReasoning(data, true)
    const kind = readString(data.kind)
    const value = kind === undefined || TEXT_KINDS.has(kind) ? finalText(data) : undefined
    this.transcript.update((items) => {
      const exists = items.some((item) => item.id === partId && item.kind === "assistant")
      if (!exists && value === undefined) return items
      const withItem = exists
        ? items
        : appendAssistantChunk(items, partId, reasoning ? { reasoning: "" } : { text: "" })
      if (value === undefined) return finishAssistantMessage(withItem, partId)
      return finishAssistantMessage(withItem, partId, reasoning ? { text: "", reasoning: value } : { text: value })
    })
  }

  private requestCall(data: JsonRecord): void {
    const callId = readString(data.callId)
    if (callId === undefined) return
    const capability = readRecord(data.capability)
    const name = readString(capability?.name) ?? "tool"
    const detail =
      "input" in data ? summarizeToolInput(data.input) : (readString(readRecord(data.inputRef)?.preview) ?? "")
    this.transcript.update((items) =>
      upsertToolCall(items, callId, {
        title: readString(capability?.label) ?? name,
        toolKind: toolKindForName(name),
        status: "pending",
        detail,
      }),
    )
  }

  private settleCall(data: JsonRecord): void {
    const callId = readString(data.callId)
    if (callId === undefined) return
    const completed = readString(data.outcome) === "completed"
    const output =
      "output" in data ? toolOutputText(data.output) : (readString(readRecord(data.outputRef)?.preview) ?? "")
    const failure = completed ? undefined : (errorText(data.error) ?? readString(data.reason))
    this.transcript.update((items) =>
      upsertToolCall(items, callId, {
        status: completed ? "completed" : "failed",
        output: [output, failure ?? ""].filter((part) => part !== "").join("\n"),
      }),
    )
  }

  private openInteraction(data: JsonRecord): void {
    const interactionId = readString(data.interactionId)
    if (interactionId === undefined) return
    const request = readRecord(data.request)
    const promptText = readString(request?.prompt) ?? ""
    const title = readString(request?.title) ?? (promptText !== "" ? promptText : "The agent asks for permission")
    const link = readString(readRecord(request?.link)?.url) ?? readString(readRecord(request?.signIn)?.url)
    const detail = [title === promptText ? "" : promptText, link === undefined ? "" : `Open ${link}`]
      .filter((part) => part !== "")
      .join("\n")
    const options = permissionOptions(readArray(request?.options))
    this.transcript.update((items) =>
      addPermissionRequest(items, {
        id: interactionId,
        title,
        detail,
        options: options.length > 0 ? options : [DISMISS_OPTION],
      }),
    )
  }

  private settleTurn(data: JsonRecord): void {
    const turnId = readString(data.turnId)
    if (turnId === undefined) return
    if (this.turnId === turnId) this.turnId = undefined
    this.transcript.update(finishStreamingMessages)
    this.transcript.update(cancelPendingPermissions)
    const ended: EndedTurn = { outcome: readString(data.outcome) ?? "completed", error: errorText(data.error) }
    remember(this.endedTurns, turnId, ended)
    const pending = this.pending
    if (pending !== null && pending.turnId === turnId) this.endWith(pending, ended)
  }

  private settleDeliveryEvent(data: JsonRecord): void {
    const deliveryId = readString(data.deliveryId)
    if (deliveryId === undefined) return
    const outcome = readString(data.outcome)
    const settled: SettledDelivery = {
      outcome: isDeliveryOutcome(outcome) ? outcome : "failed",
      reason: readString(data.reason),
    }
    this.deliveryFacts(deliveryId).settled = settled

    const pending = this.pending
    if (pending !== null && pending.deliveryId === deliveryId) this.settleDelivery(pending, settled)
    else if (this.answers.delete(deliveryId) && settled.outcome !== "handled" && settled.outcome !== "awaiting-input") {
      this.notify(settled.reason ?? `The agent ${settled.outcome} the answer.`, "error")
    }
  }

  /** Records the turn a delivery started, and settles the prompt when that turn already ended. */
  private linkTurn(deliveryId: string, turnId: string): void {
    this.deliveryFacts(deliveryId).turnId = turnId
    const pending = this.pending
    if (pending === null || pending.deliveryId !== deliveryId) return
    pending.turnId = turnId
    const ended = this.endedTurns.get(turnId)
    if (ended !== undefined) this.endWith(pending, ended)
  }

  /** Ties the prompt to the delivery the agent accepted, and settles it when the agent already ended it. */
  private linkDelivery(pending: PendingTurn, deliveryId: string): void {
    if (this.pending !== pending) return
    pending.deliveryId = deliveryId
    const facts = this.deliveries.get(deliveryId)
    pending.turnId = facts?.turnId
    const ended = pending.turnId === undefined ? undefined : this.endedTurns.get(pending.turnId)
    if (ended !== undefined) this.endWith(pending, ended)
    else if (facts?.settled !== undefined) this.settleDelivery(pending, facts.settled)
  }

  private endWith(pending: PendingTurn, ended: EndedTurn): void {
    if (!this.endTurn(pending)) return
    if (ended.outcome === "failed") pending.reject(new Error(ended.error ?? "The agent's turn failed"))
    else pending.resolve()
  }

  private deliveryFacts(deliveryId: string): DeliveryFacts {
    let facts = this.deliveries.get(deliveryId)
    if (facts === undefined) {
      facts = {}
      remember(this.deliveries, deliveryId, facts)
    }
    return facts
  }

  /** Ends the turn a delivery started. `awaiting-input` leaves it open until the user answers. */
  private settleDelivery(pending: PendingTurn, settled: SettledDelivery): void {
    if (this.pending !== pending) return
    switch (settled.outcome) {
      case "handled":
      case "applied":
        if (this.endTurn(pending)) pending.resolve()
        return
      case "awaiting-input":
        return
      default:
        if (this.endTurn(pending))
          pending.reject(new Error(settled.reason ?? `The agent ${settled.outcome} the message.`))
    }
  }

  // ---------------------------------------------------------------- internals

  private async follow(): Promise<void> {
    try {
      await followSessionStream({
        url: this.client.streamUrl(this.id),
        headers: () => this.client.headers(),
        signal: this.stream.signal,
        onEvent: (event) => this.handleEvent(event),
        onLog: this.onLog,
        fetch: this.client.fetch,
      })
    } catch (error) {
      if (!this.disposed) this.fail(`The connection to the agent ended: ${errorMessage(error)}`)
    }
  }

  /** Records a failure that ended the session: the transcript shows it and pending work fails. */
  private fail(message: string): void {
    if (this.failure !== undefined) return
    this.failure = message
    this.notify(message, "error")
    const pending = this.pending
    this.pending = null
    pending?.reject(new Error(message))
  }

  private endTurn(pending: PendingTurn): boolean {
    if (this.pending !== pending) return false
    this.pending = null
    return true
  }

  private rememberAnswer(deliveryId: string): void {
    this.answers.add(deliveryId)
    while (this.answers.size > RECENT_FACTS) this.answers.delete(this.answers.values().next().value!)
  }

  private notify(text: string, level: Notice["level"] = "info"): void {
    const id = `notice:${++this.noticeCount}`
    this.transcript.update((items) => addNotice(items, { id, level, text }))
  }
}

const TEXT_KINDS: ReadonlySet<string> = new Set(["text", "reasoning", "thought"])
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
  // A completed part that is not the reply is narration: the agent talking through what it is doing.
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

function permissionOptions(value: readonly unknown[] | undefined): PermissionOption[] {
  return (value ?? []).flatMap((entry) => {
    const option = readRecord(entry)
    const id = readString(option?.id)
    if (id === undefined || option === undefined) return []
    return [{ id, label: readString(option.label) ?? id, kind: permissionKind(option) }]
  })
}

/** Whether an option allows or rejects, read from its id, label and style. */
function permissionKind(option: JsonRecord): PermissionOptionKind {
  const text = `${readString(option.id) ?? ""} ${readString(option.label) ?? ""}`.toLowerCase()
  const rejects =
    /(deny|reject|decline|disallow|refuse|\bno\b|cancel)/.test(text) || readString(option.style) === "danger"
  if (/always|forever|remember/.test(text)) return rejects ? "reject_always" : "allow_always"
  if (rejects) return "reject_once"
  return /(allow|approve|accept|confirm|\byes\b|\bok\b|proceed|continue)/.test(text) ? "allow_once" : "other"
}

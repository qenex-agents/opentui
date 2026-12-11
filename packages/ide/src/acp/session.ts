/**
 * One ACP session: a conversation with an agent, reduced to the shared transcript.
 *
 * The agent streams `session/update` notifications while a `session/prompt` request is
 * open, and may ask for permission in the middle of the turn. The prompt resolves when the
 * agent answers, which is the end of the turn.
 */

import {
  Transcript,
  addNotice,
  addPermissionRequest,
  appendAssistantChunk,
  appendUserMessage,
  cancelPendingPermissions,
  finishStreamingMessages,
  resolvePermissionRequest,
  setPlan,
  upsertToolCall,
  type AgentSession,
  type Notice,
} from "../agent/transcript.js"
import { readRecord, readString, type JsonRecord } from "../json.js"
import type { JsonRpcConnection } from "../jsonrpc/index.js"
import { contentText, noticeLevel, permissionOptions, planEntries, readCommands, toolCallFields } from "./normalize.js"
import type { AcpCommand, AcpPermissionOutcome } from "./protocol.js"

/** What a session needs from the client that runs the agent process. */
export interface AcpSessionHost {
  /** The connection to the agent. */
  readonly connection: JsonRpcConnection
  /** The agent's name, as it reported it. */
  readonly agentLabel: string
  log(text: string): void
  /** Stops the agent process, which ends every session on it. */
  dispose(): Promise<void>
}

/** How long a cancelled turn waits for the agent's answer before the IDE settles it. */
const CANCEL_GRACE_MS = 10_000

const CANCELLED: AcpPermissionOutcome = { outcome: { outcome: "cancelled" } }

const STOP_REASON_NOTICES: Readonly<Record<string, string>> = {
  max_tokens: "The agent stopped at its output limit.",
  max_turn_requests: "The agent stopped after too many tool calls.",
  refusal: "The agent declined to answer this message.",
}

interface Turn {
  /** The message id used for chunks that arrive without one. */
  readonly messageId: string
  readonly resolve: () => void
  readonly reject: (error: unknown) => void
}

export class AcpAgentSession implements AgentSession {
  readonly id: string
  readonly kind = "acp" as const
  readonly label: string
  readonly transcript = new Transcript()

  private readonly host: AcpSessionHost
  /** Answers owed to the agent's `session/request_permission` requests, by transcript id. */
  private readonly permissions = new Map<string, (outcome: AcpPermissionOutcome) => void>()
  private turn: Turn | null = null
  private turnCount = 0
  private permissionCount = 0
  private noticeCount = 0
  private cancelTimer: ReturnType<typeof setTimeout> | undefined
  private agentCommands: readonly AcpCommand[] = []
  private agentModeId: string | undefined
  private disposed = false

  constructor(id: string, host: AcpSessionHost) {
    this.id = id
    this.host = host
    this.label = host.agentLabel
  }

  /** The slash commands the agent announced, newest list first. */
  get commands(): readonly AcpCommand[] {
    return this.agentCommands
  }

  /** The session mode the agent last reported. */
  get modeId(): string | undefined {
    return this.agentModeId
  }

  isBusy(): boolean {
    return this.turn !== null
  }

  async prompt(text: string): Promise<void> {
    if (this.disposed) throw new Error("The agent session has ended")
    if (this.turn) throw new Error("The agent is still working on the previous message")
    const number = ++this.turnCount
    await new Promise<void>((resolve, reject) => {
      const turn: Turn = { messageId: `turn:${number}`, resolve, reject }
      this.turn = turn
      this.transcript.update((items) => appendUserMessage(items, `user:${number}`, text))
      this.host.connection
        .request<unknown>("session/prompt", { sessionId: this.id, prompt: [{ type: "text", text }] })
        .then(
          (result) => {
            // A turn the IDE already settled (see `cancel`) keeps its outcome.
            if (!this.finishTurn(turn)) return
            const stopReason = readString(readRecord(result)?.stopReason)
            const notice = stopReason === undefined ? undefined : STOP_REASON_NOTICES[stopReason]
            if (notice !== undefined) this.notify(notice, "warning")
            resolve()
          },
          (error: unknown) => {
            if (this.finishTurn(turn)) reject(error)
          },
        )
    })
  }

  async cancel(): Promise<void> {
    const turn = this.turn
    if (!turn) return
    this.host.connection.notify("session/cancel", { sessionId: this.id })
    // ACP: a client that cancels answers every pending permission request with `cancelled`.
    this.answerPendingPermissions(CANCELLED)
    // The agent must answer the prompt with the `cancelled` stop reason. One that never
    // answers would leave the IDE busy forever, so the turn is settled here after a grace period.
    this.cancelTimer ??= setTimeout(() => {
      this.cancelTimer = undefined
      if (this.finishTurn(turn)) turn.resolve()
    }, CANCEL_GRACE_MS)
  }

  async respond(permissionId: string, optionId: string): Promise<void> {
    const resolve = this.permissions.get(permissionId)
    const request = this.transcript.getItems().find((item) => item.id === permissionId)
    if (!resolve || request?.kind !== "permission" || !request.options.some((option) => option.id === optionId)) {
      throw new Error("That permission request is no longer waiting for an answer")
    }
    this.permissions.delete(permissionId)
    this.transcript.update((items) => resolvePermissionRequest(items, permissionId, { optionId }))
    resolve({ outcome: { outcome: "selected", optionId } })
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.handleAgentClosed("the session was closed")
    await this.host.dispose()
  }

  /** Ends the session because the agent is gone. The client calls this when its connection closes. */
  handleAgentClosed(reason: string): void {
    if (this.disposed) return
    this.disposed = true
    const turn = this.turn
    if (turn !== null && this.finishTurn(turn)) turn.reject(new Error(`The agent stopped: ${reason}`))
  }

  /** Answers the agent's `session/request_permission` once the user picks an option. */
  handlePermissionRequest(params: unknown): Promise<AcpPermissionOutcome> {
    const record = readRecord(params)
    const options = permissionOptions(record?.options)
    if (this.disposed || options.length === 0) return Promise.resolve(CANCELLED)

    const toolCall = readRecord(record?.toolCall)
    const toolCallId = readString(toolCall?.toolCallId)
    const fields = toolCallFields(toolCall)
    const id = `permission:${++this.permissionCount}`
    return new Promise((resolve) => {
      this.permissions.set(id, resolve)
      this.transcript.update((items) => {
        const next = toolCallId === undefined ? items : upsertToolCall(items, toolCallId, fields)
        return addPermissionRequest(next, {
          id,
          title: fields.title ?? "The agent asks for permission",
          detail: fields.detail ?? "",
          options,
        })
      })
    })
  }

  /** Applies one `session/update` from the agent. */
  handleUpdate(update: unknown): void {
    if (this.disposed) return
    const record = readRecord(update)
    switch (readString(record?.sessionUpdate)) {
      case "agent_message_chunk": {
        const text = contentText(record?.content)
        if (text !== "")
          this.transcript.update((items) => appendAssistantChunk(items, this.messageId(record), { text }))
        return
      }
      case "agent_thought_chunk": {
        const reasoning = contentText(record?.content)
        if (reasoning !== "")
          this.transcript.update((items) => appendAssistantChunk(items, this.messageId(record), { reasoning }))
        return
      }
      case "tool_call":
      case "tool_call_update": {
        const toolCallId = readString(record?.toolCallId)
        if (toolCallId !== undefined)
          this.transcript.update((items) => upsertToolCall(items, toolCallId, toolCallFields(record)))
        return
      }
      case "plan":
        this.transcript.update((items) => setPlan(items, "plan", planEntries(record?.entries)))
        return
      case "available_commands_update":
        this.agentCommands = readCommands(record?.availableCommands)
        this.host.log(`commands: ${this.agentCommands.map((command) => `/${command.name}`).join(", ") || "none"}`)
        return
      case "current_mode_update":
        this.agentModeId = readString(record?.currentModeId)
        return
      case "notice": {
        const title = readString(record?.title) ?? ""
        const description = readString(record?.description) ?? ""
        const text = title === "" ? description : description === "" ? title : `${title}: ${description}`
        if (text !== "") this.notify(text, noticeLevel(readString(record?.severity)))
        return
      }
      default:
        // `user_message_chunk` repeats what the user sent, and usage, compaction and
        // sub-agent updates have nothing to show in this transcript.
        return
    }
  }

  // ---------------------------------------------------------------- internals

  /**
   * Settles the requests a turn left open. Returns false when `turn` is no longer current,
   * which means something else already settled it.
   */
  private finishTurn(turn: Turn): boolean {
    if (this.turn !== turn) return false
    this.turn = null
    if (this.cancelTimer !== undefined) {
      clearTimeout(this.cancelTimer)
      this.cancelTimer = undefined
    }
    this.answerPendingPermissions(CANCELLED)
    this.transcript.update(finishStreamingMessages)
    return true
  }

  private answerPendingPermissions(outcome: AcpPermissionOutcome): void {
    for (const resolve of [...this.permissions.values()]) resolve(outcome)
    this.permissions.clear()
    this.transcript.update(cancelPendingPermissions)
  }

  private messageId(record: JsonRecord | undefined): string {
    return readString(record?.messageId) ?? this.turn?.messageId ?? `turn:${this.turnCount}`
  }

  private notify(text: string, level: Notice["level"] = "info"): void {
    const id = `notice:${++this.noticeCount}`
    this.transcript.update((items) => addNotice(items, { id, level, text }))
  }
}

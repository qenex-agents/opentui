/**
 * The conversation model shared by every agent transport.
 *
 * ACP agents and the QENEX agent speak different protocols; both are reduced to this
 * transcript so the UI renders one shape. The store is immutable: every change replaces
 * the item list, so a view can compare references to decide whether to repaint.
 */

export interface UserMessage {
  readonly kind: "user"
  readonly id: string
  readonly text: string
}

export interface AssistantMessage {
  readonly kind: "assistant"
  readonly id: string
  readonly text: string
  /** The agent's visible reasoning, streamed alongside the answer. */
  readonly reasoning: string
  /** True until the agent has finished writing this message. */
  readonly streaming: boolean
}

export type ToolCallStatus = "pending" | "in_progress" | "completed" | "failed"

export interface ToolCallLocation {
  readonly path: string
  readonly line?: number
}

export interface ToolCall {
  readonly kind: "tool"
  readonly id: string
  readonly title: string
  /** What the tool does: `read`, `edit`, `execute`, `search`, `fetch`, `think` or `other`. */
  readonly toolKind: string
  readonly status: ToolCallStatus
  /** A short human-readable summary of the input, such as a command or a path. */
  readonly detail: string
  /** Output the tool produced, as text. */
  readonly output: string
  readonly locations: readonly ToolCallLocation[]
}

export interface PlanEntry {
  readonly content: string
  readonly status: "pending" | "in_progress" | "completed"
  readonly priority: "low" | "medium" | "high"
}

export interface Plan {
  readonly kind: "plan"
  readonly id: string
  readonly entries: readonly PlanEntry[]
}

export type PermissionOptionKind = "allow_once" | "allow_always" | "reject_once" | "reject_always" | "other"

export interface PermissionOption {
  readonly id: string
  readonly label: string
  readonly kind: PermissionOptionKind
}

export interface PermissionRequest {
  readonly kind: "permission"
  readonly id: string
  readonly title: string
  readonly detail: string
  readonly options: readonly PermissionOption[]
  readonly status: "pending" | "resolved" | "cancelled"
  readonly selectedOptionId?: string
}

export interface Notice {
  readonly kind: "notice"
  readonly id: string
  readonly level: "info" | "warning" | "error"
  readonly text: string
}

export type TranscriptItem = UserMessage | AssistantMessage | ToolCall | Plan | PermissionRequest | Notice

/** An append-only list of items with immutable snapshots. */
export class Transcript {
  private items: readonly TranscriptItem[] = []
  private readonly listeners = new Set<() => void>()

  getItems(): readonly TranscriptItem[] {
    return this.items
  }

  /** Registers a listener and returns a function that removes it. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Applies `update` to the current items and notifies listeners when the list changed. */
  update(update: (items: readonly TranscriptItem[]) => readonly TranscriptItem[]): void {
    const next = update(this.items)
    if (next === this.items) return
    this.items = next
    for (const listener of [...this.listeners]) listener()
  }

  clear(): void {
    this.update(() => [])
  }
}

function replaceItem(
  items: readonly TranscriptItem[],
  id: string,
  replace: (item: TranscriptItem) => TranscriptItem,
): readonly TranscriptItem[] {
  const index = items.findIndex((item) => item.id === id)
  if (index === -1) return items
  const next = [...items]
  next[index] = replace(items[index]!)
  return next
}

export function appendUserMessage(
  items: readonly TranscriptItem[],
  id: string,
  text: string,
): readonly TranscriptItem[] {
  return [...items, { kind: "user", id, text }]
}

/**
 * Appends streamed text or reasoning to the assistant message `id`, creating it at the end
 * of the transcript when it does not exist yet.
 */
export function appendAssistantChunk(
  items: readonly TranscriptItem[],
  id: string,
  chunk: { text?: string; reasoning?: string },
): readonly TranscriptItem[] {
  const index = items.findIndex((item) => item.id === id && item.kind === "assistant")
  if (index === -1) {
    return [
      ...items,
      { kind: "assistant", id, text: chunk.text ?? "", reasoning: chunk.reasoning ?? "", streaming: true },
    ]
  }
  const next = [...items]
  const message = items[index] as AssistantMessage
  next[index] = {
    ...message,
    text: message.text + (chunk.text ?? ""),
    reasoning: message.reasoning + (chunk.reasoning ?? ""),
    streaming: true,
  }
  return next
}

/** Marks the assistant message `id` as finished, optionally replacing its text with the final value. */
export function finishAssistantMessage(
  items: readonly TranscriptItem[],
  id: string,
  final?: { text?: string; reasoning?: string },
): readonly TranscriptItem[] {
  return replaceItem(items, id, (item) => {
    if (item.kind !== "assistant") return item
    return {
      ...item,
      text: final?.text ?? item.text,
      reasoning: final?.reasoning ?? item.reasoning,
      streaming: false,
    }
  })
}

/** Marks every streaming assistant message as finished, which is what a turn ending means. */
export function finishStreamingMessages(items: readonly TranscriptItem[]): readonly TranscriptItem[] {
  let changed = false
  const next = items.map((item) => {
    if (item.kind !== "assistant" || !item.streaming) return item
    changed = true
    return { ...item, streaming: false }
  })
  return changed ? next : items
}

export interface ToolCallPatch {
  readonly title?: string
  readonly toolKind?: string
  readonly status?: ToolCallStatus
  readonly detail?: string
  /** Replaces the output when set; use `appendOutput` to add to it. */
  readonly output?: string
  readonly appendOutput?: string
  readonly locations?: readonly ToolCallLocation[]
}

/** Creates the tool call `id` at the end of the transcript, or patches the one that already exists. */
export function upsertToolCall(
  items: readonly TranscriptItem[],
  id: string,
  patch: ToolCallPatch,
): readonly TranscriptItem[] {
  const index = items.findIndex((item) => item.id === id && item.kind === "tool")
  if (index === -1) {
    const created: ToolCall = {
      kind: "tool",
      id,
      title: patch.title ?? id,
      toolKind: patch.toolKind ?? "other",
      status: patch.status ?? "pending",
      detail: patch.detail ?? "",
      output: patch.output ?? patch.appendOutput ?? "",
      locations: patch.locations ?? [],
    }
    return [...items, created]
  }
  const next = [...items]
  const tool = items[index] as ToolCall
  next[index] = {
    ...tool,
    title: patch.title ?? tool.title,
    toolKind: patch.toolKind ?? tool.toolKind,
    status: patch.status ?? tool.status,
    detail: patch.detail ?? tool.detail,
    output: patch.output ?? tool.output + (patch.appendOutput ?? ""),
    locations: patch.locations ?? tool.locations,
  }
  return next
}

/** Replaces the plan `id`, creating it when it is new. */
export function setPlan(
  items: readonly TranscriptItem[],
  id: string,
  entries: readonly PlanEntry[],
): readonly TranscriptItem[] {
  const plan: Plan = { kind: "plan", id, entries }
  const index = items.findIndex((item) => item.id === id && item.kind === "plan")
  if (index === -1) return [...items, plan]
  const next = [...items]
  next[index] = plan
  return next
}

export function addPermissionRequest(
  items: readonly TranscriptItem[],
  request: Omit<PermissionRequest, "kind" | "status">,
): readonly TranscriptItem[] {
  if (items.some((item) => item.id === request.id)) return items
  return [...items, { kind: "permission", status: "pending", ...request }]
}

/** Records the user's answer to a permission request. Unknown ids and options are ignored. */
export function resolvePermissionRequest(
  items: readonly TranscriptItem[],
  id: string,
  outcome: { optionId: string } | { cancelled: true },
): readonly TranscriptItem[] {
  return replaceItem(items, id, (item) => {
    if (item.kind !== "permission" || item.status !== "pending") return item
    if ("cancelled" in outcome) return { ...item, status: "cancelled" }
    if (!item.options.some((option) => option.id === outcome.optionId)) return item
    return { ...item, status: "resolved", selectedOptionId: outcome.optionId }
  })
}

/** Settles every pending permission request as cancelled, for when a turn ends without an answer. */
export function cancelPendingPermissions(items: readonly TranscriptItem[]): readonly TranscriptItem[] {
  let changed = false
  const next = items.map((item) => {
    if (item.kind !== "permission" || item.status !== "pending") return item
    changed = true
    return { ...item, status: "cancelled" as const }
  })
  return changed ? next : items
}

export function addNotice(
  items: readonly TranscriptItem[],
  notice: { id: string; level: Notice["level"]; text: string },
): readonly TranscriptItem[] {
  if (items.some((item) => item.id === notice.id)) return items
  return [...items, { kind: "notice", ...notice }]
}

/** What the UI can do with an agent, whichever protocol carries it. */
export interface AgentSession {
  readonly id: string
  readonly kind: "acp" | "qenex"
  readonly label: string
  readonly transcript: Transcript
  /** True while the agent is working on a turn. */
  isBusy(): boolean
  /** Sends a user message and resolves when the turn ends. Rejects when the turn fails. */
  prompt(text: string): Promise<void>
  /** Asks the agent to stop the current turn. */
  cancel(): Promise<void>
  /** Answers a pending permission request with one of its option ids. */
  respond(permissionId: string, optionId: string): Promise<void>
  /** Releases the session and its transport. */
  dispose(): Promise<void>
}

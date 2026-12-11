import {
  BoxRenderable,
  InputRenderable,
  InputRenderableEvents,
  ScrollBoxRenderable,
  TextRenderable,
  type CliRenderer,
  type Renderable,
} from "@opentui/core"

import type { AgentSession, PermissionRequest, TranscriptItem } from "../agent/transcript.js"
import { theme } from "./theme.js"

/** Most lines of tool output shown in the transcript. */
const MAX_TOOL_OUTPUT_LINES = 8
/** Most characters of one transcript block. */
const MAX_BLOCK_CHARS = 20_000

interface Block {
  readonly text: string
  readonly color: string
}

function clip(text: string): string {
  return text.length > MAX_BLOCK_CHARS ? `${text.slice(0, MAX_BLOCK_CHARS)}…` : text
}

function toolBlocks(item: Extract<TranscriptItem, { kind: "tool" }>): Block[] {
  const icon =
    item.status === "failed" ? "✗" : item.status === "completed" ? "●" : item.status === "in_progress" ? "◐" : "○"
  const color = item.status === "failed" ? theme.error : item.status === "completed" ? theme.success : theme.warning
  const blocks: Block[] = [{ text: `${icon} ${item.title}`, color }]
  if (item.detail) blocks.push({ text: `  ${item.detail}`, color: theme.muted })
  if (item.output) {
    const lines = item.output.split("\n")
    const shown = lines.slice(0, MAX_TOOL_OUTPUT_LINES)
    blocks.push({ text: shown.map((line) => `  ${line}`).join("\n"), color: theme.muted })
    if (lines.length > shown.length)
      blocks.push({ text: `  … ${lines.length - shown.length} more lines`, color: theme.faint })
  }
  return blocks
}

function planBlocks(item: Extract<TranscriptItem, { kind: "plan" }>): Block[] {
  const mark = { completed: "[x]", in_progress: "[~]", pending: "[ ]" } as const
  return [
    { text: "Plan", color: theme.info },
    ...item.entries.map((entry) => ({
      text: `  ${mark[entry.status]} ${entry.content}`,
      color: entry.status === "completed" ? theme.muted : theme.text,
    })),
  ]
}

function permissionBlocks(item: PermissionRequest): Block[] {
  return [
    { text: `? ${item.title}`, color: theme.warning },
    ...(item.detail ? [{ text: `  ${item.detail}`, color: theme.muted }] : []),
    ...item.options.map((option, index) => ({
      text: `  ${index + 1}) ${option.label}`,
      color: option.kind.startsWith("reject") ? theme.error : theme.success,
    })),
  ]
}

/** The transcript blocks for one item. */
export function transcriptBlocks(item: TranscriptItem): Block[] {
  switch (item.kind) {
    case "user":
      return [{ text: `❯ ${clip(item.text)}`, color: theme.accent }]
    case "assistant": {
      const blocks: Block[] = []
      if (item.reasoning) blocks.push({ text: clip(item.reasoning), color: theme.faint })
      if (item.text || !item.reasoning) blocks.push({ text: clip(item.text), color: theme.text })
      return blocks
    }
    case "tool":
      return toolBlocks(item)
    case "plan":
      return planBlocks(item)
    case "permission":
      return permissionBlocks(item)
    case "notice":
      return [
        {
          text: `${item.level === "error" ? "✗" : item.level === "warning" ? "!" : "i"} ${clip(item.text)}`,
          color: item.level === "error" ? theme.error : item.level === "warning" ? theme.warning : theme.muted,
        },
      ]
  }
}

export interface AgentPaneOptions {
  onSubmit: (text: string) => void
  onCancel: () => void
  onError: (message: string) => void
}

/**
 * The agent conversation: the transcript, the prompt input and the permission prompt.
 * The pane renders any `AgentSession`, whichever protocol carries it.
 */
export class AgentPane {
  readonly root: BoxRenderable
  readonly input: InputRenderable
  private readonly renderer: CliRenderer
  private readonly options: AgentPaneOptions
  private readonly header: TextRenderable
  private readonly hint: TextRenderable
  private readonly transcript: ScrollBoxRenderable
  private session: AgentSession | null = null
  private unsubscribe: (() => void) | null = null
  private disposed = false

  constructor(renderer: CliRenderer, options: AgentPaneOptions) {
    this.renderer = renderer
    this.options = options

    this.root = new BoxRenderable(renderer, {
      id: "agent-pane",
      flexDirection: "column",
      width: 40,
      minWidth: 24,
      flexGrow: 1,
      flexShrink: 0,
      backgroundColor: theme.panel,
      border: ["left"],
      borderColor: theme.border,
    })

    this.header = new TextRenderable(renderer, {
      id: "agent-header",
      content: " AGENT",
      fg: theme.muted,
      bg: theme.panelAlt,
      height: 1,
      width: "100%",
    })
    this.transcript = new ScrollBoxRenderable(renderer, {
      id: "agent-transcript",
      flexGrow: 1,
      width: "100%",
      scrollY: true,
      scrollX: false,
      stickyScroll: true,
      stickyStart: "bottom",
      backgroundColor: theme.panel,
      contentOptions: { paddingLeft: 1, paddingRight: 1 },
    })
    this.hint = new TextRenderable(renderer, {
      id: "agent-hint",
      content: "",
      fg: theme.muted,
      height: 1,
      width: "100%",
      visible: false,
    })
    this.input = new InputRenderable(renderer, {
      id: "agent-input",
      placeholder: "Ask the agent…",
      maxLength: 16_000,
      width: "100%",
      textColor: theme.text,
      backgroundColor: theme.panelAlt,
      focusedBackgroundColor: theme.overlay,
      placeholderColor: theme.faint,
    })
    this.input.on(InputRenderableEvents.ENTER, (value: string) => {
      const text = value.trim()
      if (text === "") return
      this.input.value = ""
      this.options.onSubmit(text)
    })

    this.root.add(this.header)
    this.root.add(this.transcript)
    this.root.add(this.hint)
    this.root.add(this.input)
    this.refresh()
  }

  /** Shows another session's conversation, or the empty state when there is none. */
  setSession(session: AgentSession | null): void {
    this.unsubscribe?.()
    this.unsubscribe = null
    this.session = session
    if (session) this.unsubscribe = session.transcript.onChange(() => this.refresh())
    this.refresh()
  }

  getSession(): AgentSession | null {
    return this.session
  }

  /** The permission request waiting for an answer, if any. */
  pendingPermission(): PermissionRequest | null {
    const items = this.session?.transcript.getItems() ?? []
    for (let index = items.length - 1; index >= 0; index--) {
      const item = items[index]!
      if (item.kind === "permission" && item.status === "pending") return item
    }
    return null
  }

  /** Answers the pending permission request with its `number`-th option (1-based). */
  async chooseOption(number: number): Promise<void> {
    const pending = this.pendingPermission()
    const option = pending?.options[number - 1]
    if (!pending || !option || !this.session) return
    try {
      await this.session.respond(pending.id, option.id)
    } catch (error) {
      this.options.onError(error instanceof Error ? error.message : String(error))
    }
  }

  /** Rebuilds the transcript from the session's items. */
  refresh(): void {
    if (this.disposed) return
    for (const child of this.transcript.getChildren()) this.transcript.remove(child)

    const session = this.session
    const pending = this.pendingPermission()
    this.header.content = session ? ` AGENT · ${session.label}${session.isBusy() ? " · working…" : ""}` : " AGENT"
    this.hint.visible = pending !== null
    this.hint.content = pending ? ` Permission: press 1-${pending.options.length}, Esc cancels` : ""
    this.hint.fg = theme.warning
    // While a permission is pending the input must not swallow the digits that answer it.
    this.input.traits = { suspend: pending !== null }

    const blocks: Block[] = session
      ? session.transcript.getItems().flatMap(transcriptBlocks)
      : [
          {
            text: "No agent session yet.\nOpen one from the command palette, then ask it to do something.",
            color: theme.muted,
          },
        ]
    for (const block of blocks) {
      if (block.text === "") continue
      this.transcript.add(this.createBlock(block))
    }
  }

  focusInput(): void {
    this.input.focus()
  }

  dispose(): void {
    this.disposed = true
    this.unsubscribe?.()
    this.unsubscribe = null
    this.session = null
    this.root.destroyRecursively()
  }

  private createBlock(block: Block): Renderable {
    return new TextRenderable(this.renderer, {
      content: block.text,
      fg: block.color,
      width: "100%",
      wrapMode: "word",
    })
  }
}

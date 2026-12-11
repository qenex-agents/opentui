import { BoxRenderable, SelectRenderable, TextRenderable, type CliRenderer, type KeyEvent } from "@opentui/core"

import { fillSelect } from "./select-list.js"
import { theme } from "./theme.js"

export interface CompletionEntry {
  readonly label: string
  readonly detail: string
  readonly value: unknown
}

const MAX_COMPLETION_ROWS = 8

/** The completion list shown next to the caret. */
export class CompletionPopup {
  readonly root: BoxRenderable
  private readonly list: SelectRenderable
  private entries: CompletionEntry[] = []
  private open = false

  constructor(renderer: CliRenderer) {
    this.root = new BoxRenderable(renderer, {
      id: "completion-popup",
      position: "absolute",
      zIndex: 90,
      backgroundColor: theme.overlay,
      border: true,
      borderStyle: "single",
      borderColor: theme.borderFocus,
      visible: false,
    })
    this.list = new SelectRenderable(renderer, {
      id: "completion-list",
      width: "100%",
      height: 1,
      options: [],
      showDescription: true,
      showSelectionIndicator: false,
      wrapSelection: true,
      backgroundColor: theme.overlay,
      textColor: theme.text,
      focusedBackgroundColor: theme.overlay,
      focusedTextColor: theme.text,
      selectedBackgroundColor: theme.selection,
      selectedTextColor: "#ffffff",
      descriptionColor: theme.muted,
      selectedDescriptionColor: theme.text,
    })
    this.root.add(this.list)
  }

  get isOpen(): boolean {
    return this.open
  }

  /** Shows entries below the cell at `x`, `y` on screen, clamped to the renderer. */
  show(entries: CompletionEntry[], x: number, y: number, rendererWidth: number, rendererHeight: number): void {
    if (entries.length === 0) {
      this.close()
      return
    }
    this.entries = entries
    const width = Math.min(48, Math.max(20, rendererWidth - x - 1))
    const height =
      fillSelect(
        this.list,
        entries.map((entry) => ({ name: entry.label, description: entry.detail, value: entry })),
        MAX_COMPLETION_ROWS,
      ) + 2
    this.list.setSelectedIndex(0)
    this.root.width = width
    this.root.height = height
    this.root.left = Math.max(0, Math.min(x, rendererWidth - width))
    this.root.top = y + 1 + height > rendererHeight ? Math.max(0, y - height) : y + 1
    this.root.visible = true
    this.open = true
  }

  close(): void {
    this.open = false
    this.root.visible = false
    this.entries = []
  }

  selected(): CompletionEntry | null {
    return this.open ? (this.entries[this.list.getSelectedIndex()] ?? null) : null
  }

  /** Handles a key while the list is open. Returns true when the key was consumed. */
  handleKey(key: KeyEvent): boolean {
    if (!this.open) return false
    switch (key.name) {
      case "escape":
        this.close()
        return true
      case "return":
      case "kpenter":
      case "linefeed":
      case "tab":
        return true
      case "up":
        this.list.moveUp()
        return true
      case "down":
        this.list.moveDown()
        return true
      case "pageup":
        this.list.moveUp(MAX_COMPLETION_ROWS)
        return true
      case "pagedown":
        this.list.moveDown(MAX_COMPLETION_ROWS)
        return true
      default:
        return false
    }
  }

  dispose(): void {
    this.root.destroyRecursively()
  }
}

/** Documentation shown next to the caret. */
export class HoverPopup {
  readonly root: BoxRenderable
  private readonly text: TextRenderable

  constructor(renderer: CliRenderer) {
    this.root = new BoxRenderable(renderer, {
      id: "hover-popup",
      position: "absolute",
      zIndex: 90,
      width: 60,
      maxHeight: 14,
      backgroundColor: theme.overlay,
      border: true,
      borderStyle: "single",
      borderColor: theme.border,
      padding: 1,
      visible: false,
    })
    this.text = new TextRenderable(renderer, {
      id: "hover-text",
      content: "",
      fg: theme.text,
      width: "100%",
      wrapMode: "word",
    })
    this.root.add(this.text)
  }

  get isOpen(): boolean {
    return this.root.visible
  }

  show(markdown: string, x: number, y: number, rendererWidth: number): void {
    const width = Math.min(60, Math.max(20, rendererWidth - x - 1))
    this.text.content = markdown
    this.root.width = width
    this.root.left = Math.max(0, Math.min(x, rendererWidth - width))
    this.root.top = y + 1
    this.root.visible = true
  }

  close(): void {
    this.root.visible = false
  }

  dispose(): void {
    this.root.destroyRecursively()
  }
}

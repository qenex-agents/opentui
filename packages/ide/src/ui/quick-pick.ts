import {
  BoxRenderable,
  InputRenderable,
  InputRenderableEvents,
  SelectRenderable,
  TextRenderable,
  type CliRenderer,
  type KeyEvent,
  type SelectOption,
} from "@opentui/core"

import { fillSelect } from "./select-list.js"
import { theme } from "./theme.js"

export interface QuickPickItem {
  readonly label: string
  readonly description?: string
  readonly value: unknown
}

/** Most rows the list shows at once. */
const MAX_VISIBLE_ROWS = 12

/**
 * Scores `query` against `text` as a case-insensitive subsequence. Returns null when the
 * query is not a subsequence, otherwise a score that favours contiguous, early matches.
 */
export function matchScore(query: string, text: string): number | null {
  if (query === "") return 0
  const needle = query.toLowerCase()
  const haystack = text.toLowerCase()
  let score = 0
  let from = 0
  let previous = -1
  for (const char of needle) {
    const index = haystack.indexOf(char, from)
    if (index === -1) return null
    score += index === previous + 1 ? 3 : 1
    if (index === 0) score += 2
    previous = index
    from = index + 1
  }
  return score - haystack.length / 1000
}

export interface QuickPickOptions {
  title: string
  placeholder: string
  onSelect: (item: QuickPickItem) => void
  onCancel: () => void
}

/**
 * A filterable list over everything else: files, commands, symbols, references. While it
 * is open it owns the keyboard; the caller routes keys through `handleKey`.
 */
export class QuickPick {
  readonly root: BoxRenderable
  private readonly options: QuickPickOptions
  private readonly title: TextRenderable
  private readonly input: InputRenderable
  private readonly list: SelectRenderable
  private items: QuickPickItem[] = []
  private extraItems: QuickPickItem[] = []
  private visibleItems: QuickPickItem[] = []
  private loadExtras: ((query: string) => void) | null = null
  private lastQuery: string | null = null
  private prompt: ((text: string) => void) | null = null
  private open = false

  constructor(renderer: CliRenderer, options: QuickPickOptions) {
    this.options = options
    this.root = new BoxRenderable(renderer, {
      id: "quick-pick",
      position: "absolute",
      top: 1,
      left: "10%",
      width: "80%",
      zIndex: 100,
      flexDirection: "column",
      backgroundColor: theme.overlay,
      border: true,
      borderStyle: "single",
      borderColor: theme.borderFocus,
      visible: false,
    })
    this.title = new TextRenderable(renderer, {
      id: "quick-pick-title",
      content: ` ${options.title}`,
      fg: theme.muted,
      height: 1,
      width: "100%",
    })
    this.input = new InputRenderable(renderer, {
      id: "quick-pick-input",
      placeholder: options.placeholder,
      maxLength: 500,
      width: "100%",
      textColor: theme.text,
      backgroundColor: theme.panelAlt,
      placeholderColor: theme.faint,
    })
    this.list = new SelectRenderable(renderer, {
      id: "quick-pick-list",
      width: "100%",
      height: 1,
      options: [],
      showDescription: true,
      showSelectionIndicator: true,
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
    this.input.on(InputRenderableEvents.INPUT, () => this.filter())

    this.root.add(this.title)
    this.root.add(this.input)
    this.root.add(this.list)
  }

  get isOpen(): boolean {
    return this.open
  }

  /**
   * Shows the list with a fresh query. `loadExtras` is called with every new query and may add
   * items asynchronously through `setExtraItems`; they are shown after the given items.
   */
  show(title: string, items: QuickPickItem[], loadExtras?: (query: string) => void): void {
    this.title.content = ` ${title}`
    this.prompt = null
    this.loadExtras = loadExtras ?? null
    this.lastQuery = null
    this.extraItems = []
    this.list.visible = true
    this.items = items
    this.input.value = ""
    this.open = true
    this.root.visible = true
    this.filter()
    this.input.focus()
  }

  /** Shows a single text field instead of a list, for one-line answers such as a new name. */
  showPrompt(title: string, initial: string, onAccept: (text: string) => void): void {
    this.title.content = ` ${title}`
    this.prompt = onAccept
    this.loadExtras = null
    this.lastQuery = null
    this.items = []
    this.extraItems = []
    this.visibleItems = []
    this.list.options = []
    this.list.visible = false
    this.input.value = initial
    this.open = true
    this.root.visible = true
    this.input.focus()
  }

  /** Replaces the asynchronously loaded items, keeping the query. */
  setExtraItems(items: QuickPickItem[]): void {
    this.extraItems = items
    if (this.open && !this.prompt) this.filter()
  }

  close(): void {
    if (!this.open) return
    this.open = false
    this.prompt = null
    this.loadExtras = null
    this.root.visible = false
  }

  /** Handles one key while the list is open. Returns true when the key was consumed. */
  handleKey(key: KeyEvent): boolean {
    if (!this.open) return false
    if (key.name === "escape") {
      this.close()
      this.options.onCancel()
      return true
    }
    if (key.name === "return" || key.name === "kpenter" || key.name === "linefeed") {
      if (this.prompt) {
        const text = this.input.value
        this.close()
        this.prompt(text)
        return true
      }
      const item = this.visibleItems[this.list.getSelectedIndex()]
      if (item) {
        this.close()
        this.options.onSelect(item)
      }
      return true
    }
    if (key.name === "up" || (key.ctrl && key.name === "p")) {
      this.list.moveUp()
      return true
    }
    if (key.name === "down" || (key.ctrl && key.name === "n")) {
      this.list.moveDown()
      return true
    }
    if (key.name === "pageup") {
      this.list.moveUp(MAX_VISIBLE_ROWS)
      return true
    }
    if (key.name === "pagedown") {
      this.list.moveDown(MAX_VISIBLE_ROWS)
      return true
    }
    return false
  }

  dispose(): void {
    this.root.destroyRecursively()
  }

  private filter(): void {
    const query = this.input.value.trim()
    const rank = (items: QuickPickItem[]): QuickPickItem[] => {
      const scored: { item: QuickPickItem; score: number }[] = []
      for (const item of items) {
        const score = matchScore(query, `${item.label} ${item.description ?? ""}`)
        if (score !== null) scored.push({ item, score })
      }
      scored.sort((a, b) => b.score - a.score || a.item.label.localeCompare(b.item.label))
      return scored.map((entry) => entry.item)
    }
    this.visibleItems = [...rank(this.items), ...rank(this.extraItems)]

    const options: SelectOption[] = this.visibleItems.map((item) => ({
      name: item.label,
      description: item.description ?? "",
      value: item,
    }))
    fillSelect(this.list, options, MAX_VISIBLE_ROWS)
    this.list.setSelectedIndex(0)
    // Only a new query may load more items; re-filtering after `setExtraItems` must not ask again.
    if (query !== this.lastQuery) {
      this.lastQuery = query
      this.loadExtras?.(query)
    }
  }
}

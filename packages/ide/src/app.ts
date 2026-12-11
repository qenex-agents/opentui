import {
  BoxRenderable,
  CliRenderEvents,
  SelectRenderable,
  SelectRenderableEvents,
  StyledText,
  SyntaxStyle,
  TextRenderable,
  type CliRenderer,
  type KeyEvent,
  type Renderable,
  type SelectOption,
  type SyntaxStyle as SyntaxStyleType,
  type TextChunk,
} from "@opentui/core"
import { readFileSync } from "node:fs"
import { basename } from "node:path"

import type { AgentSession } from "./agent/transcript.js"
import type {
  LspCodeAction,
  LspCompletionItem,
  LspDiagnostic,
  LspDocumentSymbol,
  LspLocation,
  LspManager,
  LspRange,
  LspWorkspaceEdit,
} from "./lsp/index.js"
import { AgentPane } from "./ui/agent-pane.js"
import { EditorPane, chunk } from "./ui/editor.js"
import { CompletionPopup, HoverPopup, type CompletionEntry } from "./ui/popups.js"
import { QuickPick, type QuickPickItem } from "./ui/quick-pick.js"
import { TerminalPane } from "./ui/terminal.js"
import { syntaxTheme, theme } from "./ui/theme.js"
import {
  DocumentStore,
  FileTree,
  applyTextEdits,
  comparePositions,
  canonicalPath,
  offsetToPosition,
  positionToOffset,
  uriToPath,
  wordRangeBefore,
  type Document,
  type FileNode,
  type Utf16TextEdit,
} from "./workspace/index.js"

/** The part of the language server manager the IDE uses, so a test can supply a stand-in. */
export type LanguageService = Pick<
  LspManager,
  | "statuses"
  | "openDocument"
  | "changeDocument"
  | "saveDocument"
  | "closeDocument"
  | "getDiagnostics"
  | "onDiagnostics"
  | "completion"
  | "hover"
  | "definition"
  | "references"
  | "documentSymbols"
  | "workspaceSymbols"
  | "formatting"
  | "rename"
  | "codeActions"
  | "dispose"
>

/** One agent the IDE can talk to. `open` starts it and creates a session. */
export interface AgentEntry {
  readonly id: string
  readonly label: string
  readonly kind: "acp" | "qenex"
  open(): Promise<AgentSession>
}

export interface IdeAppOptions {
  workspaceRoot: string
  /** A file to open at startup. */
  initialFile?: string
  languageService?: LanguageService | null
  agents?: readonly AgentEntry[]
  /** Starts a shell in the bottom panel. Tests leave it off. */
  enableTerminal?: boolean
  /** Called when the user asks to quit. */
  onQuit?: () => void
}

type Pane = "files" | "editor" | "terminal" | "agent"
type BottomPanel = "terminal" | "problems"

interface Command {
  readonly title: string
  readonly run: () => void | Promise<void>
}

interface KeySpec {
  readonly name: string
  readonly ctrl?: boolean
  readonly shift?: boolean
  readonly alt?: boolean
}

const BOTTOM_PANEL_HEIGHT = 10
const SIDEBAR_WIDTH = 28
const MAX_COMPLETION_ITEMS = 200
const MESSAGE_MS = 4000

function matchesKey(key: KeyEvent, spec: KeySpec): boolean {
  return (
    key.name.toLowerCase() === spec.name &&
    key.ctrl === (spec.ctrl ?? false) &&
    key.shift === (spec.shift ?? false) &&
    (key.meta || key.option) === (spec.alt ?? false) &&
    !key.super
  )
}

const BINDINGS: readonly (KeySpec & { command: string })[] = [
  { name: "q", ctrl: true, command: "quit" },
  { name: "s", ctrl: true, command: "save" },
  { name: "p", ctrl: true, command: "openFile" },
  { name: "p", ctrl: true, shift: true, command: "commandPalette" },
  { name: "o", ctrl: true, command: "documentSymbols" },
  { name: "t", ctrl: true, command: "workspaceSymbols" },
  { name: "g", ctrl: true, command: "goToLine" },
  { name: "w", alt: true, command: "closeTab" },
  { name: "pagedown", ctrl: true, command: "nextTab" },
  { name: "pageup", ctrl: true, command: "previousTab" },
  { name: "1", ctrl: true, command: "focusFiles" },
  { name: "2", ctrl: true, command: "focusEditor" },
  { name: "3", ctrl: true, command: "focusTerminal" },
  { name: "4", ctrl: true, command: "focusAgent" },
  { name: "b", ctrl: true, shift: true, command: "toggleSidebar" },
  { name: "t", alt: true, command: "toggleTerminal" },
  { name: "d", alt: true, command: "toggleProblems" },
  { name: "g", ctrl: true, shift: true, command: "toggleAgent" },
  { name: "a", ctrl: true, shift: true, command: "switchAgent" },
  { name: "space", ctrl: true, command: "completion" },
  { name: "k", alt: true, command: "hover" },
  { name: ".", alt: true, command: "codeActions" },
  { name: "f12", command: "definition" },
  { name: "f12", shift: true, command: "references" },
  { name: "f2", command: "rename" },
  { name: "f", shift: true, alt: true, command: "format" },
  { name: "f8", command: "nextDiagnostic" },
  { name: "f8", shift: true, command: "previousDiagnostic" },
]

interface Problem {
  readonly path: string
  readonly uri: string
  readonly diagnostic: LspDiagnostic
}

/**
 * The IDE: the file tree, the tabbed editor, the bottom panel (terminal and problems),
 * the agent pane and the status bar, plus the commands and key bindings that drive them.
 *
 * Language intelligence and agents are injected, so the shell can be rendered and tested
 * without a language server or an agent process.
 */
export class IdeApp {
  readonly root: BoxRenderable
  private readonly renderer: CliRenderer
  private readonly options: IdeAppOptions
  private readonly documents = new DocumentStore()
  private readonly tree: FileTree
  private readonly lsp: LanguageService | null
  private readonly syntaxStyle: SyntaxStyleType
  private readonly editor: EditorPane
  private readonly fileList: SelectRenderable
  private readonly tabBar: TextRenderable
  private readonly statusBar: TextRenderable
  private readonly sidebar: BoxRenderable
  private readonly bottom: BoxRenderable
  private readonly bottomTitle: TextRenderable
  private readonly problemsList: SelectRenderable
  private readonly terminal: TerminalPane | null
  private readonly agentPane: AgentPane
  private readonly quickPick: QuickPick
  private readonly completion: CompletionPopup
  private readonly hover: HoverPopup
  private readonly commands = new Map<string, Command>()
  private readonly sessions = new Map<string, AgentSession>()
  private readonly opening = new Map<string, Promise<AgentSession>>()
  private agents: readonly AgentEntry[]
  private readonly diagnostics = new Map<string, LspDiagnostic[]>()
  private readonly lspOpen = new Set<string>()
  private readonly keyHandler: (key: KeyEvent) => void
  private readonly focusHandler: (renderable: Renderable | null) => void
  private readonly unsubscribeDiagnostics: (() => void) | null = null

  private tabs: string[] = []
  private activePath: string | null = null
  private pane: Pane = "editor"
  private bottomPanel: BottomPanel = "terminal"
  private agentVisible = true
  private activeAgentId: string | null = null
  private message = ""
  private messageTimer: ReturnType<typeof setTimeout> | null = null
  private completionRun = 0
  private symbolRun = 0
  private problems: Problem[] = []
  private disposed = false

  constructor(renderer: CliRenderer, options: IdeAppOptions) {
    this.renderer = renderer
    this.options = options
    this.agents = options.agents ?? []
    this.lsp = options.languageService ?? null
    this.tree = new FileTree({ root: options.workspaceRoot })
    this.syntaxStyle = SyntaxStyle.fromTheme(syntaxTheme, renderer.nativeScene)

    this.root = new BoxRenderable(renderer, {
      id: "ide",
      flexDirection: "column",
      width: "100%",
      height: "100%",
      flexGrow: 1,
      backgroundColor: theme.background,
    })

    // Sidebar: the file tree.
    this.sidebar = new BoxRenderable(renderer, {
      id: "sidebar",
      flexDirection: "column",
      width: SIDEBAR_WIDTH,
      flexShrink: 0,
      backgroundColor: theme.panel,
      border: ["right"],
      borderColor: theme.border,
    })
    this.sidebar.add(
      new TextRenderable(renderer, {
        id: "sidebar-title",
        content: ` ${basename(options.workspaceRoot) || options.workspaceRoot}`,
        fg: theme.muted,
        bg: theme.panelAlt,
        height: 1,
        width: "100%",
      }),
    )
    this.fileList = new SelectRenderable(renderer, {
      id: "file-list",
      width: "100%",
      flexGrow: 1,
      options: [],
      showDescription: false,
      showSelectionIndicator: false,
      wrapSelection: false,
      backgroundColor: theme.panel,
      textColor: theme.text,
      focusedBackgroundColor: theme.panel,
      focusedTextColor: theme.text,
      selectedBackgroundColor: theme.selection,
      selectedTextColor: "#ffffff",
    })
    this.fileList.on(SelectRenderableEvents.ITEM_SELECTED, (_index, option: SelectOption) => {
      const node = option.value as FileNode | undefined
      if (!node) return
      if (node.isDirectory) {
        this.tree.toggle(node.path)
        this.refreshTree()
      } else {
        this.openFile(node.path)
      }
    })
    this.sidebar.add(this.fileList)

    // Centre: tabs, editor, bottom panel.
    const center = new BoxRenderable(renderer, {
      id: "center",
      flexDirection: "column",
      flexGrow: 1,
      minWidth: 20,
      backgroundColor: theme.background,
    })
    this.tabBar = new TextRenderable(renderer, {
      id: "tab-bar",
      content: "",
      height: 1,
      width: "100%",
      wrapMode: "none",
      bg: theme.panelAlt,
    })
    this.editor = new EditorPane(renderer, {
      syntaxStyle: this.syntaxStyle,
      onContentChange: (text) => this.onEditorChange(text),
      onCursorChange: () => this.onCursorChange(),
    })
    this.bottom = new BoxRenderable(renderer, {
      id: "bottom",
      flexDirection: "column",
      height: BOTTOM_PANEL_HEIGHT,
      flexShrink: 0,
      backgroundColor: theme.panel,
      border: ["top"],
      borderColor: theme.border,
      visible: false,
    })
    this.bottomTitle = new TextRenderable(renderer, {
      id: "bottom-title",
      content: "",
      fg: theme.muted,
      bg: theme.panelAlt,
      height: 1,
      width: "100%",
    })
    this.terminal = options.enableTerminal ? new TerminalPane(renderer, { cwd: options.workspaceRoot }) : null
    this.problemsList = new SelectRenderable(renderer, {
      id: "problems-list",
      width: "100%",
      flexGrow: 1,
      options: [],
      showDescription: true,
      showSelectionIndicator: false,
      backgroundColor: theme.panel,
      textColor: theme.text,
      focusedBackgroundColor: theme.panel,
      focusedTextColor: theme.text,
      selectedBackgroundColor: theme.selection,
      selectedTextColor: "#ffffff",
      descriptionColor: theme.muted,
      selectedDescriptionColor: theme.text,
    })
    this.problemsList.on(SelectRenderableEvents.ITEM_SELECTED, (_index, option: SelectOption) => {
      const problem = option.value as Problem | undefined
      if (problem) this.openLocation({ uri: problem.uri, range: problem.diagnostic.range })
    })
    this.bottom.add(this.bottomTitle)
    this.bottom.add(this.problemsList)
    if (this.terminal) this.bottom.add(this.terminal.root)

    center.add(this.tabBar)
    center.add(this.editor.root)
    center.add(this.bottom)

    // Agent pane and status bar.
    this.agentPane = new AgentPane(renderer, {
      onSubmit: (text) => void this.submitToAgent(text),
      onCancel: () => void this.cancelAgent(),
      onError: (message) => this.setMessage(message),
    })
    this.statusBar = new TextRenderable(renderer, {
      id: "status-bar",
      content: "",
      height: 1,
      width: "100%",
      wrapMode: "none",
      bg: theme.panelAlt,
    })

    const main = new BoxRenderable(renderer, {
      id: "main",
      flexDirection: "row",
      flexGrow: 1,
      width: "100%",
    })
    main.add(this.sidebar)
    main.add(center)
    main.add(this.agentPane.root)

    this.quickPick = new QuickPick(renderer, {
      title: "",
      placeholder: "Type to filter",
      onSelect: (item) => this.onQuickPickSelect(item),
      onCancel: () => this.focusPane("editor"),
    })
    this.completion = new CompletionPopup(renderer)
    this.hover = new HoverPopup(renderer)

    this.root.add(main)
    this.root.add(this.statusBar)
    this.root.add(this.quickPick.root)
    this.root.add(this.completion.root)
    this.root.add(this.hover.root)
    renderer.root.add(this.root)

    this.registerCommands()
    this.keyHandler = (key) => this.handleKey(key)
    renderer.keyInput.on("keypress", this.keyHandler)
    this.focusHandler = (renderable) => this.onFocusChange(renderable)
    renderer.on(CliRenderEvents.FOCUSED_RENDERABLE, this.focusHandler)

    if (this.lsp) {
      this.unsubscribeDiagnostics = this.lsp.onDiagnostics((uri, diagnostics) => {
        this.diagnostics.set(uri, [...diagnostics])
        this.refreshDiagnostics()
      })
    }

    this.refreshTree()
    this.refreshTabs()
    this.refreshStatus()
  }

  /** Opens the initial file and gives the editor the keyboard. */
  start(): void {
    if (this.options.initialFile) {
      try {
        this.openFile(this.options.initialFile)
      } catch (error) {
        this.setMessage(error instanceof Error ? error.message : String(error))
      }
    }
    this.focusPane("editor")
  }

  /** Replaces the agents that can be switched to. */
  setAgents(agents: readonly AgentEntry[]): void {
    this.agents = agents
  }

  /** Finishes any pending syntax highlighting, so a captured frame shows the final colours. */
  async flushHighlights(): Promise<void> {
    await this.editor.flushHighlight()
  }

  // ---------------------------------------------------------------- documents

  private activeDocument(): Document | null {
    return this.activePath ? (this.documents.get(this.activePath) ?? null) : null
  }

  /** Opens a file in a tab and shows it. */
  openFile(path: string): void {
    const document = this.documents.open(path)
    if (!this.tabs.includes(document.path)) this.tabs.push(document.path)
    this.activate(document.path)
  }

  private activate(path: string): void {
    const document = this.documents.get(path)
    if (!document) return
    this.activePath = path
    this.completion.close()
    this.hover.close()
    this.editor.show(document.text, document.language.filetype)
    this.editor.setDiagnostics(this.diagnostics.get(document.uri) ?? [])

    if (this.lsp && !this.lspOpen.has(document.uri)) {
      this.lspOpen.add(document.uri)
      this.lsp.openDocument({
        uri: document.uri,
        languageId: document.language.id,
        version: document.version,
        text: document.text,
      })
    }
    this.refreshTabs()
    this.refreshStatus()
    this.selectInTree(path)
    this.focusPane("editor")
  }

  private onEditorChange(text: string): void {
    const document = this.activeDocument()
    if (!document || document.text === text) return
    this.documents.update(document.path, text)
    this.lsp?.changeDocument(document.uri, document.version, text)
    this.refreshTabs()
    this.refreshStatus()
  }

  private onCursorChange(): void {
    this.completion.close()
    this.hover.close()
    this.refreshStatus()
  }

  private save(): void {
    const document = this.activeDocument()
    if (!document) return
    try {
      this.documents.save(document.path)
    } catch (error) {
      this.setMessage(error instanceof Error ? error.message : String(error))
      return
    }
    this.lsp?.saveDocument(document.uri, document.text)
    this.refreshTabs()
    this.setMessage(`Saved ${basename(document.path)}`)
  }

  private closeTab(): void {
    const document = this.activeDocument()
    if (!document) return
    if (document.dirty) {
      this.setMessage("Save the file before closing its tab (Ctrl+S)")
      return
    }
    const index = this.tabs.indexOf(document.path)
    this.tabs.splice(index, 1)
    this.documents.close(document.path)
    if (this.lspOpen.delete(document.uri)) this.lsp?.closeDocument(document.uri)
    this.diagnostics.delete(document.uri)
    const next = this.tabs[Math.min(index, this.tabs.length - 1)]
    if (next) {
      this.activate(next)
    } else {
      this.activePath = null
      this.editor.show("", null)
      this.refreshTabs()
      this.refreshDiagnostics()
      this.refreshStatus()
    }
  }

  private cycleTab(step: number): void {
    if (this.tabs.length < 2 || !this.activePath) return
    const index = this.tabs.indexOf(this.activePath)
    this.activate(this.tabs[(index + step + this.tabs.length) % this.tabs.length]!)
  }

  /** Applies text edits to the open document, as one undoable change. */
  private applyEditsToActive(edits: readonly Utf16TextEdit[]): void {
    const document = this.activeDocument()
    const first = edits[0]
    if (!document || !first) return
    const caret = positionToOffset(document.text, first.range.start) + first.newText.length
    const updated = applyTextEdits(document.text, edits)
    this.editor.editor.replaceText(updated)
    this.editor.setCursor(offsetToPosition(updated, caret))
  }

  /** Applies a workspace edit to open buffers and to files on disk. */
  async applyWorkspaceEdit(edit: LspWorkspaceEdit): Promise<boolean> {
    try {
      for (const [uri, edits] of Object.entries(edit)) {
        if (edits.length === 0) continue
        const path = uriToPath(uri)
        const open = this.documents.get(path)
        if (open) {
          const updated = applyTextEdits(open.text, edits)
          if (path === this.activePath) this.editor.editor.replaceText(updated)
          else this.documents.update(path, updated)
          continue
        }
        this.documents.open(path)
        this.documents.applyEdits(path, edits)
        this.documents.save(path)
        this.documents.close(path)
      }
      return true
    } catch (error) {
      this.setMessage(`Edit failed: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  private openLocation(location: LspLocation): void {
    let path: string
    try {
      path = uriToPath(location.uri)
    } catch {
      this.setMessage(`Cannot open ${location.uri}`)
      return
    }
    try {
      this.openFile(path)
    } catch (error) {
      this.setMessage(error instanceof Error ? error.message : String(error))
      return
    }
    this.editor.setCursor(location.range.start)
    this.editor.selectRange(location.range)
  }

  // ---------------------------------------------------------------- file tree

  private refreshTree(): void {
    const rows = this.tree.rows()
    const options: SelectOption[] = rows.map((row) => ({
      name: `${"  ".repeat(row.depth)}${row.isDirectory ? (row.expanded ? "▾ " : "▸ ") : "  "}${row.name}`,
      description: "",
      value: row,
    }))
    const selected = this.fileList.getSelectedIndex()
    this.fileList.options = options
    this.fileList.setSelectedIndex(Math.min(selected, Math.max(0, options.length - 1)))
  }

  private selectInTree(path: string): void {
    const index = this.tree.rows().findIndex((row) => row.path === path)
    if (index >= 0) this.fileList.setSelectedIndex(index)
  }

  private selectedTreeNode(): FileNode | null {
    const option = this.fileList.getSelectedOption()
    return (option?.value as FileNode | undefined) ?? null
  }

  private handleTreeKey(key: KeyEvent): boolean {
    const node = this.selectedTreeNode()
    if (!node?.isDirectory) return false
    if (key.name === "right" && !node.expanded) {
      this.tree.expand(node.path)
      this.refreshTree()
      return true
    }
    if (key.name === "left" && node.expanded) {
      this.tree.collapse(node.path)
      this.refreshTree()
      return true
    }
    return false
  }

  // ---------------------------------------------------------------- language features

  private caretScreenPosition(): { x: number; y: number } {
    const editor = this.editor.editor
    const cursor = editor.visualCursor
    return { x: editor.screenX + cursor.visualCol, y: editor.screenY + cursor.visualRow }
  }

  private async requestCompletion(): Promise<void> {
    const document = this.activeDocument()
    if (!document || !this.lsp) return
    const run = ++this.completionRun
    this.completion.close()
    const items = await this.lsp.completion(document.uri, this.editor.cursorPosition()).catch(() => [])
    if (this.disposed || run !== this.completionRun || this.activePath !== document.path) return
    if (items.length === 0) {
      this.setMessage("No completions")
      return
    }
    const entries: CompletionEntry[] = items.slice(0, MAX_COMPLETION_ITEMS).map((item) => ({
      label: item.label,
      detail: item.detail ?? "",
      value: item,
    }))
    const { x, y } = this.caretScreenPosition()
    this.completion.show(entries, x, y, this.renderer.width, this.renderer.height)
  }

  private acceptCompletion(): void {
    const item = this.completion.selected()?.value as LspCompletionItem | undefined
    const document = this.activeDocument()
    this.completion.close()
    if (!item || !document) return
    const edits: Utf16TextEdit[] = []
    if (item.textEdit) edits.push({ range: item.textEdit.range, newText: item.textEdit.newText })
    else {
      const offset = positionToOffset(document.text, this.editor.cursorPosition())
      edits.push({ range: wordRangeBefore(document.text, offset), newText: item.insertText ?? item.label })
    }
    if (item.additionalTextEdits) edits.push(...item.additionalTextEdits)
    this.applyEditsToActive(edits)
  }

  private async showHover(): Promise<void> {
    const document = this.activeDocument()
    if (!document || !this.lsp) return
    const hover = await this.lsp.hover(document.uri, this.editor.cursorPosition()).catch(() => null)
    if (this.disposed || !hover?.contents) return
    const { x, y } = this.caretScreenPosition()
    this.hover.show(hover.contents, x, y, this.renderer.width)
  }

  private async goToDefinition(): Promise<void> {
    const document = this.activeDocument()
    if (!document || !this.lsp) return
    const locations = await this.lsp.definition(document.uri, this.editor.cursorPosition()).catch(() => [])
    const first = locations[0]
    if (!first) {
      this.setMessage("No definition found")
      return
    }
    this.openLocation(first)
  }

  private async showReferences(): Promise<void> {
    const document = this.activeDocument()
    if (!document || !this.lsp) return
    const locations = await this.lsp.references(document.uri, this.editor.cursorPosition(), true).catch(() => [])
    if (locations.length === 0) {
      this.setMessage("No references found")
      return
    }
    this.showLocations("References", locations)
  }

  private showLocations(title: string, locations: readonly LspLocation[]): void {
    const items: QuickPickItem[] = locations.map((location) => {
      let path = location.uri
      try {
        path = this.tree.relative(uriToPath(location.uri))
      } catch {
        // Keep the URI when it is not a file.
      }
      return {
        label: `${path}:${location.range.start.line + 1}:${location.range.start.character + 1}`,
        value: location,
      }
    })
    this.quickPick.show(title, items)
  }

  private flattenSymbols(symbols: readonly LspDocumentSymbol[], depth = 0): QuickPickItem[] {
    return symbols.flatMap((symbol) => [
      {
        label: `${"  ".repeat(depth)}${symbol.name}`,
        description: symbol.detail ?? "",
        value: symbol.selectionRange,
      },
      ...this.flattenSymbols(symbol.children, depth + 1),
    ])
  }

  private async showDocumentSymbols(): Promise<void> {
    const document = this.activeDocument()
    if (!document || !this.lsp) return
    const symbols = await this.lsp.documentSymbols(document.uri).catch(() => [])
    if (symbols.length === 0) {
      this.setMessage("No symbols in this file")
      return
    }
    this.quickPick.show("Go to symbol", this.flattenSymbols(symbols))
  }

  private showWorkspaceSymbols(): void {
    if (!this.lsp) return
    this.quickPick.show("Go to symbol in workspace", [])
  }

  private async format(): Promise<void> {
    const document = this.activeDocument()
    if (!document || !this.lsp) return
    const edits = await this.lsp.formatting(document.uri).catch(() => [])
    if (edits.length === 0) {
      this.setMessage("Nothing to format")
      return
    }
    this.applyEditsToActive(edits as Utf16TextEdit[])
  }

  private rename(): void {
    const document = this.activeDocument()
    if (!document || !this.lsp) return
    const position = this.editor.cursorPosition()
    const line = document.text.split("\n")[position.line] ?? ""
    const word = line.slice(0, position.character).match(/[\p{L}\p{N}_$]+$/u)?.[0] ?? ""
    this.quickPick.showPrompt("Rename symbol to", word, (name) => {
      if (!name || name === word) return
      void this.lsp
        ?.rename(document.uri, position, name)
        .then(async (edit) => {
          if (edit) await this.applyWorkspaceEdit(edit)
          else this.setMessage("Rename is not available here")
        })
        .catch((error: unknown) => this.setMessage(error instanceof Error ? error.message : String(error)))
      this.focusPane("editor")
    })
  }

  private async showCodeActions(): Promise<void> {
    const document = this.activeDocument()
    if (!document || !this.lsp) return
    const position = this.editor.cursorPosition()
    const range: LspRange = { start: position, end: position }
    const context = this.diagnostics.get(document.uri) ?? []
    const actions = await this.lsp.codeActions(document.uri, range, context).catch(() => [])
    if (actions.length === 0) {
      this.setMessage("No code actions here")
      return
    }
    this.quickPick.show(
      "Code actions",
      actions.map((action) => ({ label: action.title, description: action.kind ?? "", value: action })),
    )
  }

  // ---------------------------------------------------------------- diagnostics

  private refreshDiagnostics(): void {
    const problems: Problem[] = []
    for (const document of this.documents.list()) {
      for (const diagnostic of this.diagnostics.get(document.uri) ?? []) {
        problems.push({ path: document.path, uri: document.uri, diagnostic })
      }
    }
    problems.sort(
      (a, b) =>
        a.path.localeCompare(b.path) ||
        comparePositions(a.diagnostic.range.start, b.diagnostic.range.start) ||
        (a.diagnostic.severity ?? 1) - (b.diagnostic.severity ?? 1),
    )
    this.problems = problems
    this.problemsList.options = problems.map((problem) => ({
      name: `${this.tree.relative(problem.path)}:${problem.diagnostic.range.start.line + 1}:${problem.diagnostic.range.start.character + 1}`,
      description: problem.diagnostic.message.split("\n")[0] ?? "",
      value: problem,
    }))

    const document = this.activeDocument()
    if (document) this.editor.setDiagnostics(this.diagnostics.get(document.uri) ?? [])
    this.refreshStatus()
  }

  private cycleDiagnostic(step: number): void {
    if (this.problems.length === 0) {
      this.setMessage("No problems in open files")
      return
    }
    const document = this.activeDocument()
    const cursor = this.editor.cursorPosition()
    const sameFile = this.problems.filter((problem) => problem.path === document?.path)
    const ordered = step > 0 ? this.problems : [...this.problems].reverse()
    const here = step > 0 ? sameFile : [...sameFile].reverse()
    const next =
      here.find((problem) => comparePositions(problem.diagnostic.range.start, cursor) === step) ??
      ordered.find((problem) => problem.path !== document?.path) ??
      ordered[0]
    if (next) this.openLocation({ uri: next.uri, range: next.diagnostic.range })
  }

  // ---------------------------------------------------------------- agents

  private async activateAgent(id: string): Promise<boolean> {
    const entry = this.agents.find((candidate) => candidate.id === id)
    if (!entry) return false
    let session = this.sessions.get(id)
    if (!session) {
      this.setMessage(`Starting ${entry.label}…`)
      try {
        session = await this.openSession(entry)
      } catch (error) {
        this.setMessage(`${entry.label} did not start: ${error instanceof Error ? error.message : String(error)}`)
        return false
      }
      if (this.disposed) {
        void session.dispose()
        return false
      }
      this.sessions.set(id, session)
      session.transcript.onChange(() => this.refreshStatus())
    }
    this.activeAgentId = id
    this.agentPane.setSession(session)
    this.refreshStatus()
    return true
  }

  /** Starts the agent once, however many callers ask while it is starting. */
  private openSession(entry: AgentEntry): Promise<AgentSession> {
    let pending = this.opening.get(entry.id)
    if (!pending) {
      pending = entry.open()
      this.opening.set(entry.id, pending)
      const forget = () => {
        if (this.opening.get(entry.id) === pending) this.opening.delete(entry.id)
      }
      pending.then(forget, forget)
    }
    return pending
  }

  /** Focuses the agent pane on the active agent, or the first configured one, starting it when it has no session yet. */
  private async focusAgent(): Promise<void> {
    this.focusPane("agent")
    const id = this.activeAgentId ?? this.agents[0]?.id
    if (id && !this.sessions.has(id)) await this.activateAgent(id)
  }

  private async submitToAgent(text: string): Promise<void> {
    if (!this.activeAgentId && !(this.agents.length > 0 && (await this.activateAgent(this.agents[0]!.id)))) {
      this.setMessage('No agent is configured. Add one under "agents" in the config file.')
      return
    }
    const session = this.activeAgentId ? this.sessions.get(this.activeAgentId) : undefined
    if (!session) return
    try {
      await session.prompt(text)
    } catch (error) {
      this.setMessage(`Agent: ${error instanceof Error ? error.message : String(error)}`)
    }
    this.refreshStatus()
  }

  private async cancelAgent(): Promise<void> {
    const session = this.activeAgentId ? this.sessions.get(this.activeAgentId) : undefined
    if (!session?.isBusy()) return
    try {
      await session.cancel()
    } catch (error) {
      this.setMessage(`Agent: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // ---------------------------------------------------------------- commands and keys

  private registerCommands(): void {
    const add = (id: string, title: string, run: () => void | Promise<void>) => this.commands.set(id, { title, run })

    add("quit", "Quit", () => this.options.onQuit?.())
    add("save", "Save file", () => this.save())
    add("openFile", "Go to file…", () => this.showFileFinder())
    add("commandPalette", "Show all commands", () => this.showCommandPalette())
    add("documentSymbols", "Go to symbol in file…", () => this.showDocumentSymbols())
    add("workspaceSymbols", "Go to symbol in workspace…", () => this.showWorkspaceSymbols())
    add("goToLine", "Go to line…", () => this.showGoToLine())
    add("closeTab", "Close tab", () => this.closeTab())
    add("nextTab", "Next tab", () => this.cycleTab(1))
    add("previousTab", "Previous tab", () => this.cycleTab(-1))
    add("focusFiles", "Focus files", () => this.focusPane("files"))
    add("focusEditor", "Focus editor", () => this.focusPane("editor"))
    add("focusTerminal", "Focus terminal", () => this.focusPane("terminal"))
    add("focusAgent", "Focus agent", () => this.focusAgent())
    add("toggleSidebar", "Toggle files panel", () => {
      this.sidebar.visible = !this.sidebar.visible
      if (!this.sidebar.visible && this.pane === "files") this.focusPane("editor")
    })
    add("toggleTerminal", "Toggle terminal panel", () => this.toggleBottom("terminal"))
    add("toggleProblems", "Toggle problems panel", () => this.toggleBottom("problems"))
    add("toggleAgent", "Toggle agent panel", () => {
      this.agentVisible = !this.agentVisible
      this.agentPane.root.visible = this.agentVisible
      if (!this.agentVisible && this.pane === "agent") this.focusPane("editor")
    })
    add("switchAgent", "Switch agent…", () => this.showAgentPicker())
    add("completion", "Show completions", () => this.requestCompletion())
    add("hover", "Show hover", () => this.showHover())
    add("definition", "Go to definition", () => this.goToDefinition())
    add("references", "Find references", () => this.showReferences())
    add("rename", "Rename symbol", () => this.rename())
    add("format", "Format document", () => this.format())
    add("codeActions", "Show code actions", () => this.showCodeActions())
    add("nextDiagnostic", "Next problem", () => this.cycleDiagnostic(1))
    add("previousDiagnostic", "Previous problem", () => this.cycleDiagnostic(-1))
  }

  /** Runs a command by id. Unknown ids are ignored. */
  runCommand(id: string): void {
    const command = this.commands.get(id)
    if (!command) return
    try {
      const result = command.run()
      if (result instanceof Promise) {
        result.catch((error: unknown) => this.setMessage(error instanceof Error ? error.message : String(error)))
      }
    } catch (error) {
      this.setMessage(error instanceof Error ? error.message : String(error))
    }
  }

  private handleKey(key: KeyEvent): void {
    if (this.disposed) return

    if (this.quickPick.isOpen) {
      if (this.quickPick.handleKey(key)) key.preventDefault()
      return
    }

    if (this.completion.isOpen && this.completion.handleKey(key)) {
      if (key.name === "return" || key.name === "kpenter" || key.name === "linefeed" || key.name === "tab") {
        this.acceptCompletion()
      }
      key.preventDefault()
      return
    }

    if (this.pane === "agent" && this.agentPane.pendingPermission()) {
      if (/^[1-9]$/.test(key.name) && !key.ctrl && !key.meta && !key.option) {
        void this.agentPane.chooseOption(Number(key.name))
        key.preventDefault()
        return
      }
      if (key.name === "escape") {
        void this.cancelAgent()
        key.preventDefault()
        return
      }
    }

    if (this.pane === "files" && this.handleTreeKey(key)) {
      key.preventDefault()
      return
    }

    for (const binding of BINDINGS) {
      if (!matchesKey(key, binding)) continue
      key.preventDefault()
      this.runCommand(binding.command)
      return
    }
  }

  private onFocusChange(renderable: Renderable | null): void {
    if (renderable === this.fileList) this.pane = "files"
    else if (renderable === this.editor.editor) this.pane = "editor"
    else if (renderable === this.terminal?.root) this.pane = "terminal"
    else if (renderable === this.agentPane.input) this.pane = "agent"
    else return
    this.refreshStatus()
  }

  private focusPane(pane: Pane): void {
    this.pane = pane
    if (pane === "files") {
      if (!this.sidebar.visible) this.sidebar.visible = true
      this.fileList.focus()
    } else if (pane === "editor") {
      this.editor.editor.focus()
    } else if (pane === "terminal") {
      if (!this.terminal) {
        this.setMessage("The terminal is disabled")
        this.pane = "editor"
        this.editor.editor.focus()
        return
      }
      this.showBottom("terminal")
      this.terminal.root.focus()
    } else {
      if (!this.agentVisible) {
        this.agentVisible = true
        this.agentPane.root.visible = true
      }
      this.agentPane.focusInput()
    }
    this.refreshStatus()
  }

  private showBottom(panel: BottomPanel): void {
    this.bottomPanel = panel
    this.bottom.visible = true
    if (this.terminal) this.terminal.root.visible = panel === "terminal"
    this.problemsList.visible = panel === "problems"
    this.bottomTitle.content = panel === "terminal" ? " TERMINAL" : ` PROBLEMS (${this.problems.length})`
  }

  private toggleBottom(panel: BottomPanel): void {
    if (this.bottom.visible && this.bottomPanel === panel) {
      this.bottom.visible = false
      if (this.pane === "terminal") this.focusPane("editor")
      return
    }
    this.showBottom(panel)
    if (panel === "problems") this.problemsList.focus()
  }

  // ---------------------------------------------------------------- quick pick flows

  private showFileFinder(): void {
    const items: QuickPickItem[] = this.tree
      .allFiles()
      .map((path) => ({ label: this.tree.relative(path), value: path }))
      .sort((a, b) => a.label.localeCompare(b.label))
    this.quickPick.show("Go to file", items, (query) => this.loadWorkspaceSymbols(query))
  }

  private showCommandPalette(): void {
    const items: QuickPickItem[] = [...this.commands].map(([id, command]) => ({ label: command.title, value: id }))
    this.quickPick.show("Commands", items)
  }

  private showAgentPicker(): void {
    const agents = this.agents
    if (agents.length === 0) {
      this.setMessage('No agent is configured. Add one under "agents" in the config file.')
      return
    }
    this.quickPick.show(
      "Switch agent",
      agents.map((agent) => ({ label: agent.label, description: agent.kind.toUpperCase(), value: agent.id })),
    )
  }

  private showGoToLine(): void {
    this.quickPick.showPrompt("Go to line", "", (text) => {
      const document = this.activeDocument()
      const line = Number.parseInt(text, 10)
      if (document && Number.isFinite(line)) {
        this.editor.setCursor({
          line: Math.max(0, Math.min(line - 1, document.text.split("\n").length - 1)),
          character: 0,
        })
      }
      this.focusPane("editor")
    })
  }

  private onQuickPickSelect(item: QuickPickItem): void {
    const value = item.value
    if (typeof value === "string") {
      if (this.commands.has(value)) this.runCommand(value)
      else if (this.agents.some((agent) => agent.id === value)) void this.activateAgent(value)
      else this.openFile(value)
      return
    }
    if (value && typeof value === "object" && "uri" in value) {
      this.openLocation(value as LspLocation)
      return
    }
    if (value && typeof value === "object" && "start" in value) {
      this.editor.setCursor((value as LspRange).start)
      this.focusPane("editor")
      return
    }
    const action = value as LspCodeAction | undefined
    if (action?.edit) void this.applyWorkspaceEdit(action.edit)
    this.focusPane("editor")
  }

  /** Adds the language server's workspace symbols to the open file finder as the user types. */
  private loadWorkspaceSymbols(query: string): void {
    const run = ++this.symbolRun
    if (!this.lsp || query.length < 2) {
      this.quickPick.setExtraItems([])
      return
    }
    void this.lsp
      .workspaceSymbols(query)
      .then((symbols) => {
        if (this.disposed || run !== this.symbolRun || !this.quickPick.isOpen) return
        this.quickPick.setExtraItems(
          symbols.map((symbol) => {
            let path = symbol.location.uri
            try {
              path = this.tree.relative(uriToPath(symbol.location.uri))
            } catch {
              // Keep the URI when it is not a file.
            }
            return {
              label: symbol.name,
              description: `${path}:${symbol.location.range.start.line + 1}`,
              value: symbol.location,
            }
          }),
        )
      })
      .catch(() => {})
  }

  // ---------------------------------------------------------------- chrome

  private refreshTabs(): void {
    const chunks: TextChunk[] = []
    for (const path of this.tabs) {
      const document = this.documents.get(path)
      if (!document) continue
      const active = path === this.activePath
      chunks.push(
        chunk(
          ` ${basename(path)}${document.dirty ? " ●" : ""} `,
          active ? "#ffffff" : theme.muted,
          active ? theme.selection : theme.panelAlt,
          active,
        ),
      )
      chunks.push(chunk("│", theme.border, theme.panelAlt))
    }
    if (chunks.length === 0) chunks.push(chunk(" no file open ", theme.faint, theme.panelAlt))
    this.tabBar.content = new StyledText(chunks)
  }

  private refreshStatus(): void {
    if (this.disposed) return
    const document = this.activeDocument()
    const cursor = this.editor.cursorPosition()
    const labels: Record<Pane, string> = { files: "FILES", editor: "EDITOR", terminal: "TERMINAL", agent: "AGENT" }

    const chunks: TextChunk[] = [chunk(` ${labels[this.pane]} `, theme.background, theme.accent, true)]
    if (document) {
      chunks.push(chunk(` ${this.tree.relative(document.path)}${document.dirty ? " ●" : ""} `, theme.text))
      chunks.push(chunk(` Ln ${cursor.line + 1}, Col ${cursor.character + 1} `, theme.muted))
      chunks.push(chunk(` ${document.language.id} `, theme.muted))
    } else {
      chunks.push(chunk(" no file open ", theme.muted))
    }

    if (this.lsp) {
      const running = [...this.lsp.statuses.values()].filter((status) => status.state === "running")
      const text =
        document && running.some((status) => status.languages.includes(document.language.id))
          ? ` LSP ${document.language.id} ✓ `
          : " LSP – "
      chunks.push(chunk(text, running.length > 0 ? theme.success : theme.muted))
    }
    let errors = 0
    let warnings = 0
    for (const problem of this.problems) {
      if (problem.diagnostic.severity === 1) errors++
      else if (problem.diagnostic.severity === 2) warnings++
    }
    chunks.push(chunk(` ✗ ${errors} `, errors > 0 ? theme.error : theme.muted))
    chunks.push(chunk(` ! ${warnings} `, warnings > 0 ? theme.warning : theme.muted))

    const session = this.activeAgentId ? this.sessions.get(this.activeAgentId) : undefined
    if (session)
      chunks.push(
        chunk(` ${session.label}${session.isBusy() ? " …" : ""} `, session.isBusy() ? theme.warning : theme.info),
      )
    if (this.message) chunks.push(chunk(` ${this.message} `, theme.text, theme.panelAlt))
    this.statusBar.content = new StyledText(chunks)
    if (this.bottom.visible && this.bottomPanel === "problems") {
      this.bottomTitle.content = ` PROBLEMS (${this.problems.length})`
    }
  }

  /** Shows a message in the status bar, for example that a language server did not start. */
  notify(message: string): void {
    this.setMessage(message)
  }

  private setMessage(message: string): void {
    this.message = message
    if (this.messageTimer) clearTimeout(this.messageTimer)
    this.messageTimer = setTimeout(() => {
      this.messageTimer = null
      this.message = ""
      this.refreshStatus()
    }, MESSAGE_MS)
    this.refreshStatus()
  }

  /** Releases every renderable, process and subscription the IDE owns. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (this.messageTimer) clearTimeout(this.messageTimer)
    this.renderer.keyInput.off("keypress", this.keyHandler)
    this.renderer.off(CliRenderEvents.FOCUSED_RENDERABLE, this.focusHandler)
    this.unsubscribeDiagnostics?.()

    for (const session of this.sessions.values()) {
      await session.dispose().catch(() => {})
    }
    this.sessions.clear()
    await this.lsp?.dispose().catch(() => {})
    await this.terminal?.dispose().catch(() => {})

    this.quickPick.dispose()
    this.completion.dispose()
    this.hover.dispose()
    this.agentPane.dispose()
    this.editor.dispose()
    this.root.destroyRecursively()
    this.syntaxStyle.destroy()
  }

  // ---------------------------------------------------------------- agent file access

  /**
   * Reads a file for an agent: the open buffer when there is one, so the agent sees
   * unsaved edits, otherwise the file on disk. `line` is 1-based and `limit` is a line count.
   */
  readTextFile(path: string, line?: number, limit?: number): string {
    path = canonicalPath(path)
    const open = this.documents.get(path)
    let text: string
    if (open) {
      text = open.text
    } else {
      try {
        text = readFileSync(path, "utf8").replaceAll("\r\n", "\n")
      } catch (error) {
        throw new Error(`Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (line === undefined && limit === undefined) return text
    const lines = text.split("\n")
    const from = Math.max(0, (line ?? 1) - 1)
    const to = limit === undefined ? lines.length : from + Math.max(0, limit)
    return lines.slice(from, to).join("\n")
  }

  /** Writes a file for an agent and updates the open buffer, if any, so the editor shows the change. */
  async writeTextFile(path: string, content: string): Promise<void> {
    path = canonicalPath(path)
    const open = this.documents.get(path)
    if (open) {
      const normalized = content.replaceAll("\r\n", "\n")
      if (path === this.activePath) this.editor.editor.replaceText(normalized)
      else this.documents.update(path, normalized)
      this.documents.save(path)
      return
    }
    this.documents.open(path)
    this.documents.update(path, content.replaceAll("\r\n", "\n"))
    this.documents.save(path)
    this.documents.close(path)
  }
}

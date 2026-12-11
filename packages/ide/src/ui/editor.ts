import {
  LineNumberRenderable,
  TextareaRenderable,
  bg,
  bold,
  fg,
  getTreeSitterClient,
  type CliRenderer,
  type SyntaxStyle,
  type TextChunk,
  type TreeSitterClient,
} from "@opentui/core"

import { offsetToPosition, positionToOffset, type Utf16Position, type Utf16Range } from "../workspace/text.js"
import { theme } from "./theme.js"

/** Largest document the editor highlights, in UTF-16 code units. */
const MAX_HIGHLIGHT_CHARS = 400_000
/** How long typing must pause before the document is highlighted again. */
const HIGHLIGHT_DELAY_MS = 60
/** Most highlights applied to one line; a minified file cannot flood the native layer. */
const MAX_HIGHLIGHTS_PER_LINE = 500

interface LineSegment {
  readonly start: number
  readonly end: number
  readonly group: string
  readonly order: number
}

function specificity(group: string): number {
  return group.split(".").length
}

/**
 * Splits one document highlight into its per-line pieces, in UTF-16 offsets. A highlight
 * that spans a line break covers the text on each line, never the break itself.
 */
function splitByLine(text: string, start: number, end: number, group: string, order: number): LineSegment[] {
  const segments: LineSegment[] = []
  let from = start
  for (let newline = text.indexOf("\n", from); newline !== -1 && newline < end; newline = text.indexOf("\n", from)) {
    if (newline > from) segments.push({ start: from, end: newline, group, order })
    from = newline + 1
  }
  if (end > from) segments.push({ start: from, end, group, order })
  return segments
}

/**
 * Turns overlapping highlights on one line into consecutive, non-overlapping pieces. The
 * most specific group wins, and among equals the one the parser reported last, which is
 * how the styled-text renderer resolves them.
 */
export function resolveLineHighlights(
  segments: readonly LineSegment[],
): { start: number; end: number; group: string }[] {
  const boundaries: { offset: number; type: "start" | "end"; index: number }[] = []
  segments.forEach((segment, index) => {
    boundaries.push({ offset: segment.start, type: "start", index })
    boundaries.push({ offset: segment.end, type: "end", index })
  })
  boundaries.sort((a, b) => (a.offset !== b.offset ? a.offset - b.offset : a.type === "end" ? -1 : 1))

  const resolved: { start: number; end: number; group: string }[] = []
  const active = new Set<number>()
  let cursor = boundaries[0]?.offset ?? 0

  const best = (): string | null => {
    let winner: LineSegment | null = null
    for (const index of active) {
      const segment = segments[index]!
      if (!winner) {
        winner = segment
        continue
      }
      const bySpecificity = specificity(segment.group) - specificity(winner.group)
      if (bySpecificity > 0 || (bySpecificity === 0 && segment.order > winner.order)) winner = segment
    }
    return winner?.group ?? null
  }

  for (const boundary of boundaries) {
    if (boundary.offset > cursor) {
      const group = best()
      if (group) resolved.push({ start: cursor, end: boundary.offset, group })
      cursor = boundary.offset
    }
    if (boundary.type === "start") active.add(boundary.index)
    else active.delete(boundary.index)
  }
  return resolved
}

export interface EditorPaneOptions {
  syntaxStyle: SyntaxStyle
  treeSitter?: TreeSitterClient
  onContentChange: (text: string) => void
  onCursorChange: () => void
}

/**
 * The code editor: line numbers, the editable buffer, syntax highlighting and
 * diagnostic signs.
 *
 * The buffer addresses text in display cells and the protocols address it in UTF-16
 * offsets; `cursorPosition` and `setCursor` are the only places that convert, and they
 * use the buffer's own converters so tabs, wide characters and graphemes stay exact.
 */
export class EditorPane {
  readonly root: LineNumberRenderable
  readonly editor: TextareaRenderable
  private readonly syntaxStyle: SyntaxStyle
  private readonly treeSitter: TreeSitterClient
  private text = ""
  private filetype: string | null = null
  private highlightTimer: ReturnType<typeof setTimeout> | null = null
  private highlightRun = 0
  private disposed = false

  constructor(renderer: CliRenderer, options: EditorPaneOptions) {
    this.syntaxStyle = options.syntaxStyle
    this.treeSitter = options.treeSitter ?? getTreeSitterClient()

    this.editor = new TextareaRenderable(renderer, {
      id: "editor",
      width: "100%",
      height: "100%",
      wrapMode: "none",
      textColor: theme.text,
      backgroundColor: theme.background,
      selectionBg: theme.selection,
      selectionFg: "#ffffff",
      showCursor: true,
      cursorColor: theme.accent,
      cursorStyle: { style: "block", blinking: true },
      syntaxStyle: options.syntaxStyle,
      onContentChange: () => {
        if (this.disposed) return
        this.text = this.editor.plainText
        this.scheduleHighlight()
        options.onContentChange(this.text)
      },
      onCursorChange: () => {
        if (!this.disposed) options.onCursorChange()
      },
    })

    this.root = new LineNumberRenderable(renderer, {
      id: "editor-lines",
      target: this.editor,
      minWidth: 4,
      paddingRight: 1,
      fg: theme.gutter,
      bg: theme.gutterBackground,
      width: "100%",
      height: "100%",
    })
  }

  /** Replaces the buffer with `text`. `filetype` is the tree-sitter filetype, or null for plain text. */
  show(text: string, filetype: string | null): void {
    this.text = text
    this.filetype = filetype
    this.editor.setText(text)
    this.editor.setCursor(0, 0)
    this.scheduleHighlight()
  }

  getText(): string {
    return this.text
  }

  /** The caret as a UTF-16 position in `text`. */
  cursorPosition(): Utf16Position {
    const index = this.editor.editBuffer.cellOffsetToStringIndex(this.editor.cursorOffset)
    return offsetToPosition(this.text, index)
  }

  /** Moves the caret to a UTF-16 position in `text` and scrolls it into view. */
  setCursor(position: Utf16Position): void {
    const index = positionToOffset(this.text, position)
    this.editor.cursorOffset = this.editor.editBuffer.stringIndexToCellOffset(index)
  }

  /** Selects a UTF-16 range, which is how a definition or reference is shown. */
  selectRange(range: Utf16Range): void {
    const buffer = this.editor.editBuffer
    const start = buffer.stringIndexToCellOffset(positionToOffset(this.text, range.start))
    const end = buffer.stringIndexToCellOffset(positionToOffset(this.text, range.end))
    // Moving the caret clears a selection, so it moves first.
    this.editor.cursorOffset = end
    this.editor.setSelection(start, end)
  }

  /** Marks the lines that carry diagnostics, with the most severe one per line. */
  setDiagnostics(diagnostics: readonly { range: { start: Utf16Position }; severity?: number }[]): void {
    const worst = new Map<number, number>()
    for (const diagnostic of diagnostics) {
      const line = diagnostic.range.start.line
      const severity = diagnostic.severity ?? 1
      const current = worst.get(line)
      if (current === undefined || severity < current) worst.set(line, severity)
    }
    this.root.clearAllLineSigns()
    for (const [line, severity] of worst) {
      const color = severity === 1 ? theme.error : severity === 2 ? theme.warning : theme.info
      this.root.setLineSign(line, { before: "●", beforeColor: color })
    }
  }

  /** Highlights the document now instead of after the typing pause. */
  async flushHighlight(): Promise<void> {
    if (this.highlightTimer !== null) {
      clearTimeout(this.highlightTimer)
      this.highlightTimer = null
    }
    await this.applyHighlights()
  }

  dispose(): void {
    this.disposed = true
    this.highlightRun++
    if (this.highlightTimer !== null) clearTimeout(this.highlightTimer)
    this.highlightTimer = null
    this.root.destroyRecursively()
  }

  private scheduleHighlight(): void {
    if (this.highlightTimer !== null) clearTimeout(this.highlightTimer)
    this.highlightTimer = setTimeout(() => {
      this.highlightTimer = null
      void this.applyHighlights()
    }, HIGHLIGHT_DELAY_MS)
  }

  private async applyHighlights(): Promise<void> {
    const run = ++this.highlightRun
    const text = this.text
    const filetype = this.filetype
    if (this.disposed) return

    if (!filetype || text.length > MAX_HIGHLIGHT_CHARS) {
      this.editor.clearAllHighlights()
      return
    }

    let highlights: [number, number, string][] = []
    try {
      const result = await this.treeSitter.highlightOnce(text, filetype)
      highlights = (result.highlights ?? []) as [number, number, string][]
    } catch {
      // A parser that is missing or fails leaves the document unhighlighted.
    }
    // Typing continued while the parser worked; the newer run owns the buffer.
    if (this.disposed || run !== this.highlightRun) return

    const byLine = new Map<number, LineSegment[]>()
    highlights.forEach(([start, end, group], order) => {
      const from = Math.max(0, Math.min(start, text.length))
      const to = Math.max(from, Math.min(end, text.length))
      if (from === to) return
      let line = 0
      for (let index = text.indexOf("\n"); index !== -1 && index < from; index = text.indexOf("\n", index + 1)) line++
      for (const segment of splitByLine(text, from, to, group, order)) {
        const segments = byLine.get(line)
        if (segments) segments.push(segment)
        else byLine.set(line, [segment])
      }
    })

    const buffer = this.editor.editBuffer
    const applied: { line: number; start: number; end: number; styleId: number }[] = []
    for (const [line, segments] of byLine) {
      const lineStart = buffer.getLineStartOffset(line)
      for (const piece of resolveLineHighlights(segments).slice(0, MAX_HIGHLIGHTS_PER_LINE)) {
        const styleId = this.styleId(piece.group)
        if (styleId === null) continue
        applied.push({
          line,
          start: buffer.stringIndexToCellOffset(piece.start) - lineStart,
          end: buffer.stringIndexToCellOffset(piece.end) - lineStart,
          styleId,
        })
      }
    }

    this.editor.clearAllHighlights()
    for (const highlight of applied) {
      this.editor.addHighlight(highlight.line, {
        start: highlight.start,
        end: highlight.end,
        styleId: highlight.styleId,
      })
    }
  }

  private styleId(group: string): number | null {
    return (
      this.syntaxStyle.getStyleId(group) ??
      (group.includes(".") ? this.syntaxStyle.getStyleId(group.split(".")[0]!) : null) ??
      this.syntaxStyle.getStyleId("default")
    )
  }
}

/** A styled-text chunk, for the chrome that is built from strings. */
export function chunk(text: string, color?: string, background?: string, strong = false): TextChunk {
  let result: TextChunk = { __isChunk: true, text }
  if (color) result = fg(color)(result)
  if (background) result = bg(background)(result)
  if (strong) result = bold(result)
  return result
}

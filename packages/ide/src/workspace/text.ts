/**
 * Positions and edits on a plain string, in UTF-16 code units and LF line breaks.
 *
 * The language server protocol and the eve agent protocol both address text this way.
 * The editor addresses text in display cells, so everything that crosses between the
 * editor and a protocol goes through this module and the edit buffer's own converters;
 * bytes, code points, graphemes and cells are never mixed.
 */

export interface Utf16Position {
  /** Zero-based line. */
  readonly line: number
  /** Zero-based offset in UTF-16 code units from the start of the line. */
  readonly character: number
}

export interface Utf16Range {
  readonly start: Utf16Position
  readonly end: Utf16Position
}

export interface Utf16TextEdit {
  readonly range: Utf16Range
  readonly newText: string
}

/** Offset at which each line starts. A text with N lines has N + 1 entries; the last is `text.length`. */
export function lineStartOffsets(text: string): number[] {
  const offsets = [0]
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    offsets.push(index + 1)
  }
  return offsets
}

export function lineCount(text: string): number {
  let count = 1
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) count++
  return count
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(Math.max(Math.trunc(value), min), max)
}

/** Converts an offset to a position, clamping offsets outside the text. */
export function offsetToPosition(text: string, offset: number): Utf16Position {
  const target = clamp(offset, 0, text.length)
  let line = 0
  let lineStart = 0
  for (let index = text.indexOf("\n"); index !== -1 && index < target; index = text.indexOf("\n", index + 1)) {
    line++
    lineStart = index + 1
  }
  return { line, character: target - lineStart }
}

/** Converts a position to an offset, clamping lines and characters outside the text. */
export function positionToOffset(text: string, position: Utf16Position): number {
  const starts = lineStartOffsets(text)
  const line = clamp(position.line, 0, starts.length - 1)
  const lineStart = starts[line]!
  const lineEnd = line + 1 < starts.length ? starts[line + 1]! - 1 : text.length
  return lineStart + clamp(position.character, 0, lineEnd - lineStart)
}

export function comparePositions(a: Utf16Position, b: Utf16Position): number {
  return a.line !== b.line ? a.line - b.line : a.character - b.character
}

export function getTextRange(text: string, range: Utf16Range): string {
  return text.slice(positionToOffset(text, range.start), positionToOffset(text, range.end))
}

/**
 * Applies edits to `text` and returns the new text. Edits are applied from the end so
 * earlier offsets stay valid. An edit outside the text, an inverted range, or two edits
 * that overlap throws; nothing is returned for a partially applied batch.
 */
export function applyTextEdits(text: string, edits: readonly Utf16TextEdit[]): string {
  const resolved = edits
    .map((edit, index) => {
      const start = positionToOffset(text, edit.range.start)
      const end = positionToOffset(text, edit.range.end)
      return { index, start, end, newText: edit.newText }
    })
    .sort((a, b) => (a.start !== b.start ? b.start - a.start : b.index - a.index))

  let result = text
  let appliedUntil = text.length
  for (const edit of resolved) {
    if (edit.end < edit.start) {
      throw new RangeError(`Text edit ${edit.index} ends before it starts`)
    }
    if (edit.end > appliedUntil) {
      throw new RangeError(`Text edit ${edit.index} overlaps an edit that starts later`)
    }
    result = result.slice(0, edit.start) + edit.newText + result.slice(edit.end)
    appliedUntil = edit.start
  }
  return result
}

/** The end position of `text`. */
export function endPosition(text: string): Utf16Position {
  return offsetToPosition(text, text.length)
}

/** The word that ends at `offset`, which is what a completion replaces when no edit is given. */
export function wordRangeBefore(text: string, offset: number): Utf16Range {
  let start = offset
  while (start > 0 && /[\p{L}\p{N}_$]/u.test(text[start - 1]!)) start--
  return { start: offsetToPosition(text, start), end: offsetToPosition(text, offset) }
}

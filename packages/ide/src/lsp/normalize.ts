/**
 * Converts language server responses into the types in `protocol.ts`.
 *
 * A server is another program: a field may be missing, may have an older shape, or may be
 * null. Every reader here returns a usable value and drops what it cannot understand, so a
 * single malformed entry never costs the caller the rest of the response.
 */

import { isRecord, readArray, readNumber, readRecord, readString } from "../json.js"
import { normalizeUri } from "../workspace/uri.js"
import type {
  LspCodeAction,
  LspCompletionItem,
  LspDiagnostic,
  LspDocumentSymbol,
  LspHover,
  LspLocation,
  LspPosition,
  LspRange,
  LspSymbolInformation,
  LspTextEdit,
  LspWorkspaceEdit,
} from "./protocol.js"

const START: LspPosition = { line: 0, character: 0 }
const START_RANGE: LspRange = { start: START, end: START }

export function toPosition(value: unknown): LspPosition | undefined {
  const record = readRecord(value)
  if (!record) return undefined
  const line = readNumber(record.line)
  const character = readNumber(record.character)
  if (line === undefined || character === undefined) return undefined
  return { line, character }
}

export function toRange(value: unknown): LspRange | undefined {
  const record = readRecord(value)
  if (!record) return undefined
  const start = toPosition(record.start)
  const end = toPosition(record.end)
  if (!start || !end) return undefined
  return { start, end }
}

export function toTextEdit(value: unknown): LspTextEdit | undefined {
  const record = readRecord(value)
  if (!record) return undefined
  const range = toRange(record.range)
  const newText = readString(record.newText)
  if (!range || newText === undefined) return undefined
  return { range, newText }
}

export function toTextEdits(value: unknown): LspTextEdit[] {
  return collect(readArray(value), toTextEdit)
}

function collect<T>(entries: readonly unknown[] | undefined, convert: (value: unknown) => T | undefined): T[] {
  const result: T[] = []
  for (const entry of entries ?? []) {
    const converted = convert(entry)
    if (converted !== undefined) result.push(converted)
  }
  return result
}

/**
 * Reads the `changes` and `documentChanges` forms. A server that sends both gets its
 * versioned `documentChanges` used and its `changes` ignored, so no edit is applied twice.
 * File create, rename and delete operations carry no text edits and are skipped.
 */
export function toWorkspaceEdit(value: unknown): LspWorkspaceEdit | undefined {
  const record = readRecord(value)
  if (!record) return undefined

  const collect = (entries: readonly (readonly [unknown, unknown])[]): LspWorkspaceEdit => {
    const byUri = new Map<string, LspTextEdit[]>()
    for (const [uri, edits] of entries) {
      if (typeof uri !== "string") continue
      const list = toTextEdits(edits)
      if (list.length === 0) continue
      const key = normalizeUri(uri)
      byUri.set(key, [...(byUri.get(key) ?? []), ...list])
    }
    return Object.fromEntries(byUri)
  }

  const documentChanges = (readArray(record.documentChanges) ?? []).flatMap((change) => {
    const entry = readRecord(change)
    return [[readRecord(entry?.textDocument)?.uri, entry?.edits] as const]
  })
  const versioned = collect(documentChanges)
  if (Object.keys(versioned).length > 0) return versioned

  const changes = readRecord(record.changes)
  const plain = collect(changes ? Object.entries(changes) : [])
  return Object.keys(plain).length > 0 ? plain : undefined
}

export function toLocation(value: unknown): LspLocation | undefined {
  const record = readRecord(value)
  if (!record) return undefined
  // A LocationLink names its URI `targetUri` and its ranges `targetRange` and `targetSelectionRange`.
  const uri = readString(record.uri) ?? readString(record.targetUri)
  if (uri === undefined) return undefined
  const range = toRange(record.range) ?? toRange(record.targetSelectionRange) ?? toRange(record.targetRange)
  if (!range) return undefined
  // The server may spell the URI differently from the IDE; one spelling keeps it findable.
  return { uri: normalizeUri(uri), range }
}

/** Accepts a `Location`, a `LocationLink`, or an array of either. */
export function toLocations(value: unknown): LspLocation[] {
  return collect(readArray(value) ?? (isRecord(value) ? [value] : undefined), toLocation)
}

export function toDiagnostic(value: unknown): LspDiagnostic | undefined {
  const record = readRecord(value)
  if (!record) return undefined
  const range = toRange(record.range)
  const message = readString(record.message)
  if (!range || message === undefined) return undefined
  const code = record.code
  return {
    range,
    message,
    severity: readNumber(record.severity),
    code: typeof code === "string" || typeof code === "number" ? code : undefined,
    source: readString(record.source),
  }
}

export function toDiagnostics(value: unknown): LspDiagnostic[] {
  return collect(readArray(value), toDiagnostic)
}

export function toCompletionItem(value: unknown): LspCompletionItem | undefined {
  const record = readRecord(value)
  if (!record) return undefined
  const label = readString(record.label)
  if (label === undefined) return undefined

  const textEdit = readRecord(record.textEdit)
  const newText = readString(textEdit?.newText)
  // An InsertReplaceEdit offers two ranges; the insert range is the one that always applies.
  const range = toRange(textEdit?.range) ?? toRange(textEdit?.insert)
  const additional = readArray(record.additionalTextEdits)

  return {
    label,
    detail: readString(record.detail),
    insertText: readString(record.insertText),
    textEdit: range && newText !== undefined ? { range, newText } : undefined,
    additionalTextEdits: additional ? toTextEdits(additional) : undefined,
  }
}

/** Accepts a `CompletionItem[]` or a `CompletionList`. */
export function toCompletionItems(value: unknown): LspCompletionItem[] {
  return collect(readArray(value) ?? readArray(readRecord(value)?.items), toCompletionItem)
}

/**
 * Flattens `MarkedString`, `MarkedString[]` and `MarkupContent` into the text the hover
 * popup shows. The popup renders plain text, so a code block keeps its code and loses its fence.
 */
export function toHover(value: unknown): LspHover | null {
  const contents = hoverText(readRecord(value)?.contents)
  return contents === "" ? null : { contents }
}

function hoverText(value: unknown): string {
  if (typeof value === "string") return value
  const record = readRecord(value)
  if (record) return readString(record.value) ?? readString(record.text) ?? ""
  return (readArray(value) ?? [])
    .map(hoverText)
    .filter((part) => part !== "")
    .join("\n\n")
}

export function toDocumentSymbol(value: unknown): LspDocumentSymbol | undefined {
  const record = readRecord(value)
  if (!record) return undefined
  const name = readString(record.name)
  const range = toRange(record.range)
  const selectionRange = toRange(record.selectionRange)
  if (name === undefined || !range || !selectionRange) return undefined
  return {
    name,
    detail: readString(record.detail),
    kind: readNumber(record.kind) ?? 0,
    range,
    selectionRange,
    children: toDocumentSymbols(record.children),
  }
}

/**
 * Accepts hierarchical `DocumentSymbol[]` and the flat `SymbolInformation[]` that servers
 * without hierarchical support return.
 */
export function toDocumentSymbols(value: unknown): LspDocumentSymbol[] {
  const result: LspDocumentSymbol[] = []
  for (const entry of readArray(value) ?? []) {
    const symbol = toDocumentSymbol(entry)
    if (symbol) {
      result.push(symbol)
      continue
    }
    const flat = toSymbolInformation(entry)
    if (!flat) continue
    result.push({
      name: flat.name,
      detail: flat.containerName,
      kind: flat.kind,
      range: flat.location.range,
      selectionRange: flat.location.range,
      children: [],
    })
  }
  return result
}

/** A `WorkspaceSymbol` names only a URI; such a symbol is reported at the start of its file. */
function toUriLocation(value: unknown): LspLocation | undefined {
  const uri = readString(readRecord(value)?.uri)
  return uri === undefined ? undefined : { uri: normalizeUri(uri), range: START_RANGE }
}

export function toSymbolInformation(value: unknown): LspSymbolInformation | undefined {
  const record = readRecord(value)
  if (!record) return undefined
  const name = readString(record.name)
  const location = toLocation(record.location) ?? toUriLocation(record.location)
  if (name === undefined || !location) return undefined
  return {
    name,
    kind: readNumber(record.kind) ?? 0,
    containerName: readString(record.containerName),
    location,
  }
}

export function toWorkspaceSymbols(value: unknown): LspSymbolInformation[] {
  return collect(readArray(value), toSymbolInformation)
}

/** Keeps the actions that carry an edit; a bare command cannot be run by this IDE. */
export function toCodeActions(value: unknown): LspCodeAction[] {
  const result: LspCodeAction[] = []
  for (const entry of readArray(value) ?? []) {
    const record = readRecord(entry)
    const title = readString(record?.title)
    if (!record || title === undefined) continue
    const edit = toWorkspaceEdit(record.edit)
    if (edit) result.push({ title, kind: readString(record.kind), edit })
  }
  return result
}

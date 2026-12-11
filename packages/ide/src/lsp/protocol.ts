/**
 * The part of the Language Server Protocol this IDE exchanges with a server.
 *
 * Positions count lines and UTF-16 code units, which is what the editor and every common
 * language server use. `normalize.ts` validates what arrives on the wire; the types here
 * are what the rest of the IDE may rely on.
 */

export interface LspPosition {
  readonly line: number
  readonly character: number
}

export interface LspRange {
  readonly start: LspPosition
  readonly end: LspPosition
}

export interface LspTextEdit {
  readonly range: LspRange
  readonly newText: string
}

/** Text edits by document URI. */
export type LspWorkspaceEdit = Readonly<Record<string, readonly LspTextEdit[]>>

export interface LspLocation {
  readonly uri: string
  readonly range: LspRange
}

export const DiagnosticSeverity = { Error: 1, Warning: 2, Information: 3, Hint: 4 } as const

export interface LspDiagnostic {
  readonly range: LspRange
  /** One of `DiagnosticSeverity`. A missing severity is an error. */
  readonly severity?: number
  readonly code?: string | number
  readonly source?: string
  readonly message: string
}

export interface LspCompletionItem {
  readonly label: string
  readonly detail?: string
  readonly insertText?: string
  /** Replaces `range` with `newText`. Without it the editor replaces the word before the caret. */
  readonly textEdit?: LspTextEdit
  readonly additionalTextEdits?: readonly LspTextEdit[]
}

export interface LspHover {
  /** Markdown. */
  readonly contents: string
}

export interface LspDocumentSymbol {
  readonly name: string
  readonly detail?: string
  /** A `SymbolKind` number. */
  readonly kind: number
  readonly range: LspRange
  readonly selectionRange: LspRange
  readonly children: readonly LspDocumentSymbol[]
}

export interface LspSymbolInformation {
  readonly name: string
  /** A `SymbolKind` number. */
  readonly kind: number
  readonly containerName?: string
  readonly location: LspLocation
}

export interface LspCodeAction {
  readonly title: string
  readonly kind?: string
  /** The edit the action makes. Actions without one cannot be run by this IDE. */
  readonly edit?: LspWorkspaceEdit
}

/** An open document, as the editor knows it. */
export interface LspTextDocument {
  readonly uri: string
  readonly languageId: string
  readonly version: number
  readonly text: string
}

export type LspServerState = "starting" | "running" | "stopped" | "failed"

export interface LspServerStatus {
  readonly id: string
  readonly command: string
  readonly state: LspServerState
  readonly languages: readonly string[]
  /** Why the server failed, when it did. */
  readonly error?: string
}

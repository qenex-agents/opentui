import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"

import { languageForPath, type LanguageInfo } from "./language.js"
import { applyTextEdits, type Utf16TextEdit } from "./text.js"
import { pathToUri } from "./uri.js"

export interface Document {
  readonly path: string
  readonly uri: string
  readonly language: LanguageInfo
  /** The text with LF line breaks, indexed in UTF-16 code units. */
  text: string
  /** Increases with every change to `text`; language servers use it to order changes. */
  version: number
  /** True when `text` differs from what is on disk. */
  dirty: boolean
  /** The line break the file uses on disk. */
  eol: "\n" | "\r\n"
}

export type DocumentEvent =
  | { type: "opened"; document: Document }
  | { type: "changed"; document: Document }
  | { type: "saved"; document: Document }
  | { type: "closed"; document: Document }

/** Largest file the editor opens, in bytes. */
export const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024

export class DocumentError extends Error {}

/**
 * The open files. Text is held with LF line breaks and written back with the line break
 * the file had, so opening and saving a CRLF file does not rewrite every line.
 */
export class DocumentStore {
  private readonly documents = new Map<string, Document>()
  private readonly listeners = new Set<(event: DocumentEvent) => void>()

  /** Opens a file, or returns the document when it is already open. */
  open(path: string): Document {
    const absolute = resolve(path)
    const existing = this.documents.get(absolute)
    if (existing) return existing

    let raw: Buffer
    try {
      raw = readFileSync(absolute)
    } catch (error) {
      throw new DocumentError(`Cannot read ${absolute}: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (raw.byteLength > MAX_DOCUMENT_BYTES) {
      throw new DocumentError(`${absolute} is larger than ${MAX_DOCUMENT_BYTES} bytes`)
    }
    const eol = raw.includes("\r\n") ? "\r\n" : "\n"
    const document: Document = {
      path: absolute,
      uri: pathToUri(absolute),
      language: languageForPath(absolute),
      text: raw.toString("utf8").replaceAll("\r\n", "\n"),
      version: 1,
      dirty: false,
      eol,
    }
    this.documents.set(absolute, document)
    this.emit({ type: "opened", document })
    return document
  }

  get(path: string): Document | undefined {
    return this.documents.get(resolve(path))
  }

  list(): Document[] {
    return [...this.documents.values()]
  }

  /** Replaces the text of an open document. */
  update(path: string, text: string): Document {
    const document = this.require(path)
    if (document.text === text) return document
    document.text = text
    document.version++
    document.dirty = true
    this.emit({ type: "changed", document })
    return document
  }

  /** Applies text edits to an open document as one change. */
  applyEdits(path: string, edits: readonly Utf16TextEdit[]): Document {
    const document = this.require(path)
    return this.update(path, applyTextEdits(document.text, edits))
  }

  /** Writes the document to disk with its original line breaks. */
  save(path: string): Document {
    const document = this.require(path)
    const contents = document.eol === "\r\n" ? document.text.replaceAll("\n", "\r\n") : document.text
    try {
      mkdirSync(dirname(document.path), { recursive: true })
      writeFileSync(document.path, contents, "utf8")
    } catch (error) {
      throw new DocumentError(
        `Cannot write ${document.path}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    document.dirty = false
    this.emit({ type: "saved", document })
    return document
  }

  close(path: string): void {
    const absolute = resolve(path)
    const document = this.documents.get(absolute)
    if (!document) return
    this.documents.delete(absolute)
    this.emit({ type: "closed", document })
  }

  onChange(listener: (event: DocumentEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private require(path: string): Document {
    const document = this.documents.get(resolve(path))
    if (!document) throw new DocumentError(`${path} is not open`)
    return document
  }

  private emit(event: DocumentEvent): void {
    for (const listener of [...this.listeners]) listener(event)
  }
}

/**
 * One language server: its process, its JSON-RPC connection and the document sync for the
 * files it was given.
 *
 * A server starts on demand. Documents opened while it is starting are queued and sent
 * once `initialize` has completed, so callers never have to wait for a server before
 * opening a file.
 */

import { basename } from "node:path"

import type { LspServerConfig } from "../config.js"
import { errorMessage, isRecord, readArray, readRecord, readString, type JsonRecord } from "../json.js"
import {
  JsonRpcConnection,
  JsonRpcError,
  JsonRpcErrorCodes,
  createContentLengthDecoder,
  encodeContentLength,
  pipeText,
  spawnProcess,
  waitForExit,
  type ChildProcessHandle,
  type SpawnProcess,
} from "../jsonrpc/index.js"
import { VERSION } from "../version.js"
import { normalizeUri, pathToUri } from "../workspace/uri.js"
import {
  toCodeActions,
  toCompletionItems,
  toDiagnostics,
  toDocumentSymbols,
  toHover,
  toLocations,
  toTextEdits,
  toWorkspaceEdit,
  toWorkspaceSymbols,
} from "./normalize.js"
import type {
  LspCodeAction,
  LspCompletionItem,
  LspDiagnostic,
  LspDocumentSymbol,
  LspHover,
  LspLocation,
  LspPosition,
  LspRange,
  LspServerState,
  LspServerStatus,
  LspSymbolInformation,
  LspTextDocument,
  LspTextEdit,
  LspWorkspaceEdit,
} from "./protocol.js"

const REQUEST_TIMEOUT_MS = 15_000
const INITIALIZE_TIMEOUT_MS = 30_000
const SHUTDOWN_TIMEOUT_MS = 1_000
const EXIT_TIMEOUT_MS = 1_000

/**
 * What this client implements. A server may only use a feature it is told about here,
 * so anything absent is a request the IDE would not be able to answer or honour.
 */
const CLIENT_CAPABILITIES = {
  workspace: {
    applyEdit: true,
    workspaceEdit: { documentChanges: true },
    configuration: true,
    workspaceFolders: true,
  },
  textDocument: {
    synchronization: { didSave: true },
    completion: {
      completionItem: {
        snippetSupport: false,
        documentationFormat: ["markdown", "plaintext"],
        insertReplaceSupport: true,
      },
    },
    hover: { contentFormat: ["markdown", "plaintext"] },
    definition: { linkSupport: true },
    references: {},
    documentSymbol: { hierarchicalDocumentSymbolSupport: true },
    formatting: {},
    rename: {},
    codeAction: {
      codeActionLiteralSupport: {
        codeActionKind: {
          valueSet: ["", "quickfix", "refactor", "refactor.extract", "refactor.inline", "refactor.rewrite", "source"],
        },
      },
    },
    publishDiagnostics: {},
  },
  window: { showMessage: {}, workDoneProgress: true },
  general: { positionEncodings: ["utf-16"] },
} as const

export interface LspServerOptions {
  readonly id: string
  readonly config: LspServerConfig
  /** The language IDs this server was chosen for. */
  readonly languages: readonly string[]
  readonly workspaceRoot: string
  /** Receives the server's stderr and log messages. */
  readonly onLog: (text: string) => void
  readonly onDiagnostics: (uri: string, diagnostics: readonly LspDiagnostic[]) => void
  /** Applies an edit the server asks for through `workspace/applyEdit`. */
  readonly applyEdit?: (edit: LspWorkspaceEdit) => Promise<boolean>
  /** How the server process is started. Tests substitute an in-memory process. */
  readonly spawn?: SpawnProcess
}

interface OpenDocument {
  readonly uri: string
  readonly languageId: string
  version: number
  text: string
  /** True once `textDocument/didOpen` has been sent. */
  sent: boolean
}

function positionParams(uri: string, position: LspPosition): { textDocument: { uri: string }; position: LspPosition } {
  return { textDocument: { uri }, position }
}

/** Reads the dotted `section` path out of the configured settings. */
function sectionValue(settings: unknown, section: string | undefined): unknown {
  if (!section) return settings ?? null
  let value: unknown = settings
  for (const key of section.split(".")) {
    if (!isRecord(value)) return null
    value = value[key]
  }
  return value ?? null
}

export class LspServer {
  private readonly options: LspServerOptions
  private readonly documents = new Map<string, OpenDocument>()
  private connection: JsonRpcConnection | null = null
  private process: ChildProcessHandle | null = null
  private starting: Promise<void> | null = null
  private capabilities: JsonRecord = {}
  private state: LspServerState = "starting"
  private failure: string | undefined
  private disposed = false

  constructor(options: LspServerOptions) {
    this.options = options
  }

  get id(): string {
    return this.options.id
  }

  get command(): string {
    return this.options.config.command
  }

  get languages(): readonly string[] {
    return this.options.languages
  }

  get error(): string | undefined {
    return this.failure
  }

  get status(): LspServerStatus {
    return { id: this.id, command: this.command, state: this.state, languages: this.languages, error: this.failure }
  }

  /** Starts the server and resolves once it is initialized. A failed start stays failed. */
  start(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error(`${this.id} has been disposed`))
    this.starting ??= this.initialize().catch((error: unknown) => {
      if (this.disposed) return
      this.state = "failed"
      this.failure = errorMessage(error)
      this.log(`failed: ${this.failure}`)
      throw error
    })
    return this.starting
  }

  // ---------------------------------------------------------------- document sync

  openDocument(document: LspTextDocument): void {
    if (this.disposed) return
    this.documents.set(document.uri, { ...document, sent: false })
    this.sendDidOpen(document.uri)
  }

  changeDocument(uri: string, version: number, text: string): void {
    const document = this.documents.get(uri)
    if (!document) return
    document.version = version
    document.text = text
    if (document.sent) {
      this.connection?.notify("textDocument/didChange", { textDocument: { uri, version }, contentChanges: [{ text }] })
    }
  }

  saveDocument(uri: string, text: string): void {
    const document = this.documents.get(uri)
    if (!document?.sent) return
    const save = readRecord(this.capabilities.textDocumentSync)?.save
    if (!save) return
    const includeText = isRecord(save) && save.includeText === true
    this.connection?.notify("textDocument/didSave", { textDocument: { uri }, text: includeText ? text : undefined })
  }

  closeDocument(uri: string): void {
    const document = this.documents.get(uri)
    if (!document) return
    this.documents.delete(uri)
    if (document.sent) this.connection?.notify("textDocument/didClose", { textDocument: { uri } })
  }

  // ---------------------------------------------------------------- language features

  async completion(uri: string, position: LspPosition): Promise<LspCompletionItem[]> {
    if (!this.supports("completionProvider")) return []
    return toCompletionItems(await this.send("textDocument/completion", positionParams(uri, position)))
  }

  async hover(uri: string, position: LspPosition): Promise<LspHover | null> {
    if (!this.supports("hoverProvider")) return null
    return toHover(await this.send("textDocument/hover", positionParams(uri, position)))
  }

  async definition(uri: string, position: LspPosition): Promise<LspLocation[]> {
    if (!this.supports("definitionProvider")) return []
    return toLocations(await this.send("textDocument/definition", positionParams(uri, position)))
  }

  async references(uri: string, position: LspPosition, includeDeclaration: boolean): Promise<LspLocation[]> {
    if (!this.supports("referencesProvider")) return []
    const params = { ...positionParams(uri, position), context: { includeDeclaration } }
    return toLocations(await this.send("textDocument/references", params))
  }

  async documentSymbols(uri: string): Promise<LspDocumentSymbol[]> {
    if (!this.supports("documentSymbolProvider")) return []
    return toDocumentSymbols(await this.send("textDocument/documentSymbol", { textDocument: { uri } }))
  }

  async workspaceSymbols(query: string): Promise<LspSymbolInformation[]> {
    if (!this.supports("workspaceSymbolProvider")) return []
    return toWorkspaceSymbols(await this.send("workspace/symbol", { query }))
  }

  async formatting(uri: string): Promise<LspTextEdit[]> {
    if (!this.supports("documentFormattingProvider")) return []
    const params = { textDocument: { uri }, options: { tabSize: 2, insertSpaces: true } }
    return toTextEdits(await this.send("textDocument/formatting", params))
  }

  async rename(uri: string, position: LspPosition, newName: string): Promise<LspWorkspaceEdit | null> {
    if (!this.supports("renameProvider")) return null
    const params = { ...positionParams(uri, position), newName }
    return toWorkspaceEdit(await this.send("textDocument/rename", params)) ?? null
  }

  async codeActions(uri: string, range: LspRange, diagnostics: readonly LspDiagnostic[]): Promise<LspCodeAction[]> {
    if (!this.supports("codeActionProvider")) return []
    const params = { textDocument: { uri }, range, context: { diagnostics } }
    return toCodeActions(await this.send("textDocument/codeAction", params))
  }

  /** Stops the server: `shutdown`, then `exit`, then a kill if it does not leave on its own. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const connection = this.connection
    const child = this.process
    this.state = "stopped"
    this.documents.clear()
    if (!connection || !child) return

    try {
      await connection.request("shutdown", null, { timeoutMs: SHUTDOWN_TIMEOUT_MS })
      connection.notify("exit")
    } catch {
      // A server that is already gone, or one that never answers, is stopped the same way.
    }
    child.closeInput()
    if (!(await waitForExit(child, EXIT_TIMEOUT_MS))) child.kill()
    connection.close("disposed")
  }

  // ---------------------------------------------------------------- internals

  private async initialize(): Promise<void> {
    const { config, workspaceRoot } = this.options
    const child = (this.options.spawn ?? spawnProcess)(config.command, config.args ?? [], {
      cwd: workspaceRoot,
      env: config.env ? { ...process.env, ...config.env } : undefined,
    })
    this.process = child
    const connection = new JsonRpcConnection({
      source: child.stdout,
      sink: child.stdin,
      decoder: createContentLengthDecoder({
        onError: (error) => this.log(`dropped a message: ${errorMessage(error)}`),
      }),
      encoder: encodeContentLength,
      onRequest: (method, params) => this.handleRequest(method, params),
      onNotification: (method, params) => this.handleNotification(method, params),
      onError: (error) => this.log(errorMessage(error)),
      onClose: (reason) => this.handleClose(reason),
    })
    this.connection = connection
    pipeText(child.stderr, (text) => this.log(text))

    const rootUri = pathToUri(workspaceRoot)
    const params = {
      processId: process.pid,
      clientInfo: { name: "qenex-ide", version: VERSION },
      rootUri,
      workspaceFolders: [{ uri: rootUri, name: basename(workspaceRoot) }],
      capabilities: CLIENT_CAPABILITIES,
      initializationOptions: config.initializationOptions,
    }
    const result = await Promise.race([
      connection.request<unknown>("initialize", params, { timeoutMs: INITIALIZE_TIMEOUT_MS, onCancel: this.cancel }),
      child.exited.then(
        () => {
          throw new Error(`${config.command} exited before it was initialized`)
        },
        (error: unknown) => {
          throw new Error(`Could not start ${config.command}: ${errorMessage(error)}`)
        },
      ),
    ])

    this.capabilities = readRecord(readRecord(result)?.capabilities) ?? {}
    connection.notify("initialized", {})
    this.state = "running"
    for (const uri of this.documents.keys()) this.sendDidOpen(uri)
  }

  private sendDidOpen(uri: string): void {
    const document = this.documents.get(uri)
    if (!document || document.sent || this.state !== "running" || !this.connection) return
    document.sent = true
    this.connection.notify("textDocument/didOpen", {
      textDocument: { uri, languageId: document.languageId, version: document.version, text: document.text },
    })
  }

  private async send<T>(method: string, params: unknown): Promise<T> {
    await this.start()
    const connection = this.connection
    if (!connection || connection.isClosed) throw new Error(`${this.id} is not running`)
    return await connection.request<T>(method, params, { timeoutMs: REQUEST_TIMEOUT_MS, onCancel: this.cancel })
  }

  private readonly cancel = (id: number): void => {
    this.connection?.notify("$/cancelRequest", { id })
  }

  private supports(capability: string): boolean {
    const value = this.capabilities[capability]
    return value !== undefined && value !== null && value !== false
  }

  private handleRequest(method: string, params: unknown): unknown | Promise<unknown> {
    switch (method) {
      case "workspace/configuration": {
        const items = readArray(readRecord(params)?.items) ?? []
        const settings = this.options.config.settings
        return items.map((item) => sectionValue(settings, readString(readRecord(item)?.section)))
      }
      case "workspace/applyEdit": {
        const edit = toWorkspaceEdit(readRecord(params)?.edit)
        if (!edit) return { applied: false, failureReason: "The edit has no text changes" }
        const apply = this.options.applyEdit
        if (!apply) return { applied: false, failureReason: "This IDE cannot apply workspace edits" }
        return apply(edit).then((applied) =>
          applied ? { applied } : { applied, failureReason: "The edit could not be applied" },
        )
      }
      // The IDE has no dialogs, dynamic registrations or refreshes; every one of these
      // requests is answered with null, which the protocol defines as "nothing to do".
      case "window/showMessageRequest":
      case "window/workDoneProgress/create":
      case "client/registerCapability":
      case "client/unregisterCapability":
      case "workspace/semanticTokens/refresh":
      case "workspace/inlayHint/refresh":
      case "workspace/codeLens/refresh":
      case "workspace/diagnostic/refresh":
        return null
      default:
        throw new JsonRpcError(JsonRpcErrorCodes.MethodNotFound, `Unsupported method ${method}`)
    }
  }

  private handleNotification(method: string, params: unknown): void {
    switch (method) {
      case "textDocument/publishDiagnostics": {
        const record = readRecord(params)
        const uri = readString(record?.uri)
        if (uri !== undefined) this.options.onDiagnostics(normalizeUri(uri), toDiagnostics(record?.diagnostics))
        return
      }
      case "window/showMessage":
      case "window/logMessage": {
        const message = readString(readRecord(params)?.message)
        if (message) this.log(message)
        return
      }
      default:
        // Progress, telemetry and cancellation notifications need no answer.
        return
    }
  }

  private handleClose(reason: string): void {
    if (this.disposed) return
    this.state = "failed"
    this.failure ??= reason
    this.log(`connection closed: ${reason}`)
  }

  private log(text: string): void {
    this.options.onLog(text)
  }
}

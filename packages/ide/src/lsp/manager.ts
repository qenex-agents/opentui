/**
 * Routes documents and requests to the language servers that handle them.
 *
 * A server is started the first time a document of one of its languages is opened, and
 * then serves every request for the documents assigned to it. A language without a
 * server, and a request for a document that is not open, simply has no answer.
 */

import { existsSync } from "node:fs"
import { join } from "node:path"

import type { LspServerConfig } from "../config.js"
import type { SpawnProcess } from "../jsonrpc/index.js"
import { DEFAULT_LSP_SERVERS } from "./defaults.js"
import type {
  LspCodeAction,
  LspCompletionItem,
  LspDiagnostic,
  LspDocumentSymbol,
  LspHover,
  LspLocation,
  LspPosition,
  LspRange,
  LspServerStatus,
  LspSymbolInformation,
  LspTextDocument,
  LspTextEdit,
  LspWorkspaceEdit,
} from "./protocol.js"
import { LspServer } from "./server.js"

export interface LspManagerOptions {
  readonly workspaceRoot: string
  /** Servers from the config file. An entry is merged over the built-in server with the same id. */
  readonly servers?: Readonly<Record<string, LspServerConfig>>
  readonly onLog?: (serverId: string, text: string) => void
  /** Called once when a server cannot be started. */
  readonly onStartError?: (server: LspServerStatus) => void
  /** Applies an edit a server asks for through `workspace/applyEdit`. */
  readonly applyEdit?: (edit: LspWorkspaceEdit) => Promise<boolean>
  /** How a server process is started. Tests substitute an in-memory process. */
  readonly spawn?: SpawnProcess
}

interface ServerDefinition {
  readonly id: string
  readonly config: LspServerConfig
  readonly languages: readonly string[]
}

/** A status object that reads the server's current state, so a stored status never goes stale. */
function liveStatus(server: LspServer): LspServerStatus {
  return {
    id: server.id,
    command: server.command,
    get state() {
      return server.status.state
    },
    get languages() {
      return server.languages
    },
    get error() {
      return server.error
    },
  }
}

export class LspManager {
  private readonly options: LspManagerOptions
  private readonly definitions = new Map<string, ServerDefinition>()
  private readonly servers = new Map<string, LspServer>()
  private readonly statusById = new Map<string, LspServerStatus>()
  /** The server each open document was sent to, by URI. */
  private readonly documents = new Map<string, string>()
  /** Diagnostics by URI, then by server id, so one server clearing its list keeps the others. */
  private readonly diagnostics = new Map<string, Map<string, readonly LspDiagnostic[]>>()
  private readonly listeners = new Set<(uri: string, diagnostics: readonly LspDiagnostic[]) => void>()
  private disposed = false

  constructor(options: LspManagerOptions) {
    this.options = options
    const configs = new Map<string, LspServerConfig>()
    for (const [id, config] of Object.entries(options.servers ?? {})) {
      configs.set(id, { ...DEFAULT_LSP_SERVERS[id], ...config })
    }
    for (const [id, config] of Object.entries(DEFAULT_LSP_SERVERS)) {
      if (!configs.has(id)) configs.set(id, config)
    }
    for (const [id, config] of configs) {
      if (config.enabled === false) continue
      this.definitions.set(id, { id, config, languages: config.languages ?? [id] })
    }
  }

  /** Every server that has been started, by id. Each status reflects the server's current state. */
  get statuses(): ReadonlyMap<string, LspServerStatus> {
    return this.statusById
  }

  // ---------------------------------------------------------------- document sync

  openDocument(document: LspTextDocument): void {
    if (this.disposed || this.documents.has(document.uri)) return
    const definition = this.definitionFor(document.languageId)
    if (!definition) return
    const server = this.serverFor(definition)
    this.documents.set(document.uri, server.id)
    server.openDocument(document)
  }

  changeDocument(uri: string, version: number, text: string): void {
    this.serverForUri(uri)?.changeDocument(uri, version, text)
  }

  saveDocument(uri: string, text: string): void {
    this.serverForUri(uri)?.saveDocument(uri, text)
  }

  closeDocument(uri: string): void {
    const server = this.serverForUri(uri)
    this.documents.delete(uri)
    server?.closeDocument(uri)
  }

  // ---------------------------------------------------------------- language features

  async completion(uri: string, position: LspPosition): Promise<LspCompletionItem[]> {
    return (await this.serverForUri(uri)?.completion(uri, position)) ?? []
  }

  async hover(uri: string, position: LspPosition): Promise<LspHover | null> {
    return (await this.serverForUri(uri)?.hover(uri, position)) ?? null
  }

  async definition(uri: string, position: LspPosition): Promise<LspLocation[]> {
    return (await this.serverForUri(uri)?.definition(uri, position)) ?? []
  }

  async references(uri: string, position: LspPosition, includeDeclaration: boolean): Promise<LspLocation[]> {
    return (await this.serverForUri(uri)?.references(uri, position, includeDeclaration)) ?? []
  }

  async documentSymbols(uri: string): Promise<LspDocumentSymbol[]> {
    return (await this.serverForUri(uri)?.documentSymbols(uri)) ?? []
  }

  /** Asks every started server, so a workspace with several languages finds symbols in all of them. */
  async workspaceSymbols(query: string): Promise<LspSymbolInformation[]> {
    const lists = await Promise.all(
      [...this.servers.values()].map((server) => server.workspaceSymbols(query).catch(() => [])),
    )
    return lists.flat()
  }

  async formatting(uri: string): Promise<LspTextEdit[]> {
    return (await this.serverForUri(uri)?.formatting(uri)) ?? []
  }

  async rename(uri: string, position: LspPosition, newName: string): Promise<LspWorkspaceEdit | null> {
    return (await this.serverForUri(uri)?.rename(uri, position, newName)) ?? null
  }

  async codeActions(uri: string, range: LspRange, diagnostics: readonly LspDiagnostic[]): Promise<LspCodeAction[]> {
    return (await this.serverForUri(uri)?.codeActions(uri, range, diagnostics)) ?? []
  }

  // ---------------------------------------------------------------- diagnostics

  getDiagnostics(uri: string): readonly LspDiagnostic[] {
    return [...(this.diagnostics.get(uri)?.values() ?? [])].flat()
  }

  /** Registers a listener for every diagnostics update and returns a function that removes it. */
  onDiagnostics(listener: (uri: string, diagnostics: readonly LspDiagnostic[]) => void): () => void {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }

  /** Stops every server. */
  async dispose(): Promise<void> {
    this.disposed = true
    const servers = [...this.servers.values()]
    this.servers.clear()
    this.documents.clear()
    this.diagnostics.clear()
    this.listeners.clear()
    await Promise.all(servers.map((server) => server.dispose()))
  }

  // ---------------------------------------------------------------- internals

  private definitionFor(languageId: string): ServerDefinition | undefined {
    const { workspaceRoot } = this.options
    for (const definition of this.definitions.values()) {
      if (!definition.languages.includes(languageId)) continue
      const markers = definition.config.rootMarkers
      if (markers && !markers.some((marker) => existsSync(join(workspaceRoot, marker)))) continue
      return definition
    }
    return undefined
  }

  private serverFor(definition: ServerDefinition): LspServer {
    const existing = this.servers.get(definition.id)
    if (existing) return existing

    const server = new LspServer({
      id: definition.id,
      config: definition.config,
      languages: definition.languages,
      workspaceRoot: this.options.workspaceRoot,
      onLog: (text) => this.options.onLog?.(definition.id, text),
      onDiagnostics: (uri, diagnostics) => this.publish(definition.id, uri, diagnostics),
      applyEdit: this.options.applyEdit,
      spawn: this.options.spawn,
    })
    this.servers.set(definition.id, server)
    this.statusById.set(definition.id, liveStatus(server))
    // A failed start is recorded in the status and the log; requests wait on the same failed start.
    void server.start().catch(() => this.options.onStartError?.(server.status))
    return server
  }

  private serverForUri(uri: string): LspServer | undefined {
    const id = this.documents.get(uri)
    return id === undefined ? undefined : this.servers.get(id)
  }

  private publish(serverId: string, uri: string, diagnostics: readonly LspDiagnostic[]): void {
    const byServer = this.diagnostics.get(uri) ?? new Map<string, readonly LspDiagnostic[]>()
    if (diagnostics.length === 0) byServer.delete(serverId)
    else byServer.set(serverId, diagnostics)
    if (byServer.size === 0) this.diagnostics.delete(uri)
    else this.diagnostics.set(uri, byServer)

    const all = [...byServer.values()].flat()
    for (const listener of [...this.listeners]) listener(uri, all)
  }
}

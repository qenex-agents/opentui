/**
 * An ACP agent as a child process: its JSON-RPC connection, the files it asks for and the
 * sessions it runs.
 *
 * The client owns the process. Disposing it, or a session on it, stops the agent.
 */

import { errorMessage, readArray, readNumber, readRecord, readString } from "../json.js"
import {
  JsonRpcConnection,
  JsonRpcError,
  JsonRpcErrorCodes,
  createNdjsonDecoder,
  encodeNdjson,
  pipeText,
  spawnProcess,
  waitForExit,
  type ChildProcessHandle,
  type SpawnProcess,
} from "../jsonrpc/index.js"
import {
  ACP_PROTOCOL_VERSION,
  AcpErrorCodes,
  type AcpAgentInfo,
  type AcpAuthMethod,
  type AcpInitializeParams,
  type AcpInitializeResult,
  type AcpNewSessionParams,
} from "./protocol.js"
import { AcpAgentSession, type AcpSessionHost } from "./session.js"

/** The file access an agent asks the IDE for. The host decides which paths are allowed. */
export interface AcpHost {
  /** Reads a file. `line` is 1-based and `limit` counts lines. */
  readTextFile(path: string, line?: number, limit?: number): string | Promise<string>
  writeTextFile(path: string, content: string): void | Promise<void>
}

export interface AcpClientInfo {
  readonly name: string
  readonly title?: string
  readonly version: string
}

export interface AcpClientOptions {
  readonly command: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  /** The session's working directory. ACP requires an absolute path. */
  readonly cwd: string
  readonly host: AcpHost
  readonly clientInfo: AcpClientInfo
  /** Receives the agent's stderr. */
  readonly onStderr?: (text: string) => void
  /** Receives protocol errors and other diagnostics. */
  readonly onLog?: (text: string) => void
  /** How the agent process is started. Tests substitute an in-memory process. */
  readonly spawn?: SpawnProcess
}

const INITIALIZE_TIMEOUT_MS = 30_000
const SESSION_TIMEOUT_MS = 30_000
const EXIT_TIMEOUT_MS = 1_000

export class AcpClient implements AcpSessionHost {
  private readonly options: AcpClientOptions
  private readonly sessions = new Map<string, AcpAgentSession>()
  private connectionValue: JsonRpcConnection | null = null
  private process: ChildProcessHandle | null = null
  private agent: AcpInitializeResult | null = null
  private starting: Promise<void> | null = null
  private disposal: Promise<void> | null = null
  private disposed = false

  constructor(options: AcpClientOptions) {
    this.options = options
  }

  get connection(): JsonRpcConnection {
    if (!this.connectionValue) throw new Error(`${this.options.command} is not running`)
    return this.connectionValue
  }

  get agentLabel(): string {
    const info = this.agent?.agentInfo
    return info?.title ?? info?.name ?? this.options.command
  }

  log(text: string): void {
    this.options.onLog?.(text)
  }

  /** Starts the agent and negotiates the protocol. A start that fails leaves the client disposed. */
  start(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("The agent client has been disposed"))
    this.starting ??= this.initialize().catch(async (error: unknown) => {
      await this.dispose().catch(() => {})
      throw error
    })
    return this.starting
  }

  /** Creates a session on the started agent. */
  async newSession(): Promise<AcpAgentSession> {
    await this.start()
    const params: AcpNewSessionParams = { cwd: this.options.cwd, mcpServers: [] }
    let result: unknown
    try {
      result = await this.connection.request<unknown>("session/new", params, { timeoutMs: SESSION_TIMEOUT_MS })
    } catch (error) {
      if (error instanceof JsonRpcError && error.code === AcpErrorCodes.AuthRequired) {
        throw new Error(authRequiredMessage(this.agent?.authMethods))
      }
      throw error
    }
    const sessionId = readString(readRecord(result)?.sessionId)
    if (sessionId === undefined) throw new Error("The agent did not return a session id")
    const session = new AcpAgentSession(sessionId, this)
    this.sessions.set(sessionId, session)
    return session
  }

  /** Stops the agent process, which ends every session on it. Safe to call more than once. */
  dispose(): Promise<void> {
    this.disposal ??= this.shutdown()
    return this.disposal
  }

  // ---------------------------------------------------------------- internals

  private async initialize(): Promise<void> {
    const { command, cwd } = this.options
    const child = (this.options.spawn ?? spawnProcess)(command, this.options.args ?? [], {
      cwd,
      env: this.options.env ? { ...process.env, ...this.options.env } : undefined,
    })
    this.process = child
    const connection = new JsonRpcConnection({
      source: child.stdout,
      sink: child.stdin,
      decoder: createNdjsonDecoder({ onError: (error) => this.log(`dropped a message: ${errorMessage(error)}`) }),
      encoder: encodeNdjson,
      onRequest: (method, params) => this.handleRequest(method, params),
      onNotification: (method, params) => this.handleNotification(method, params),
      onError: (error) => this.log(errorMessage(error)),
      onClose: (reason) => this.handleClose(reason),
    })
    this.connectionValue = connection
    pipeText(child.stderr, (text) => (this.options.onStderr ?? this.options.onLog)?.(text))

    const params: AcpInitializeParams = {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
      clientInfo: this.options.clientInfo,
    }
    const result = await Promise.race([
      connection.request<unknown>("initialize", params, { timeoutMs: INITIALIZE_TIMEOUT_MS }),
      child.exited.then(
        () => {
          throw new Error(`${command} exited before it was initialized`)
        },
        (error: unknown) => {
          throw new Error(`Could not start ${command}: ${errorMessage(error)}`)
        },
      ),
    ])

    const record = readRecord(result)
    const protocolVersion = readNumber(record?.protocolVersion)
    if (protocolVersion !== ACP_PROTOCOL_VERSION) {
      throw new Error(
        `The agent speaks ACP version ${protocolVersion ?? "unknown"}; this IDE speaks version ${ACP_PROTOCOL_VERSION}`,
      )
    }
    this.agent = {
      protocolVersion,
      agentInfo: readAgentInfo(record?.agentInfo),
      authMethods: readAuthMethods(record?.authMethods),
    }
  }

  private async shutdown(): Promise<void> {
    this.disposed = true
    // Closing the connection ends every session: turns fail and permissions are answered.
    this.connectionValue?.close("the agent was stopped")
    const child = this.process
    if (!child) return
    // ACP has no shutdown handshake; closing stdin is how an agent is told to exit.
    child.closeInput()
    if (!(await waitForExit(child, EXIT_TIMEOUT_MS))) {
      child.kill()
      await waitForExit(child, EXIT_TIMEOUT_MS)
    }
  }

  private handleClose(reason: string): void {
    for (const session of this.sessions.values()) session.handleAgentClosed(reason)
    this.sessions.clear()
    if (!this.disposed) this.log(`connection closed: ${reason}`)
  }

  private handleRequest(method: string, params: unknown): unknown | Promise<unknown> {
    const record = readRecord(params)
    switch (method) {
      case "fs/read_text_file": {
        const path = readString(record?.path)
        if (path === undefined)
          throw new JsonRpcError(JsonRpcErrorCodes.InvalidParams, "fs/read_text_file needs a path")
        return this.readTextFile(path, readNumber(record?.line), readNumber(record?.limit))
      }
      case "fs/write_text_file": {
        const path = readString(record?.path)
        const content = readString(record?.content)
        if (path === undefined || content === undefined) {
          throw new JsonRpcError(JsonRpcErrorCodes.InvalidParams, "fs/write_text_file needs a path and content")
        }
        return this.options.host.writeTextFile(path, content)
      }
      case "session/request_permission": {
        const session = this.sessionFor(record?.sessionId)
        if (!session) throw unknownSession(record?.sessionId)
        return session.handlePermissionRequest(params)
      }
      default:
        // The IDE offers no terminals and no other client methods.
        throw new JsonRpcError(JsonRpcErrorCodes.MethodNotFound, `Unsupported method ${method}`)
    }
  }

  private async readTextFile(
    path: string,
    line: number | undefined,
    limit: number | undefined,
  ): Promise<{ content: string }> {
    try {
      return { content: await this.options.host.readTextFile(path, line, limit) }
    } catch (error) {
      // ACP: a file that cannot be read is a missing resource. A host that needs another
      // code for its own reasons says so with a JsonRpcError.
      if (error instanceof JsonRpcError) throw error
      throw new JsonRpcError(AcpErrorCodes.ResourceNotFound, errorMessage(error), { path })
    }
  }

  private handleNotification(method: string, params: unknown): void {
    // `$/cancel_request` needs no answer: a permission request the agent withdraws is
    // settled when its turn ends.
    if (method !== "session/update") return
    const record = readRecord(params)
    const session = this.sessionFor(record?.sessionId)
    if (session) session.handleUpdate(record?.update)
    else this.log(`update for unknown session ${JSON.stringify(record?.sessionId)}`)
  }

  private sessionFor(sessionId: unknown): AcpAgentSession | undefined {
    return typeof sessionId === "string" ? this.sessions.get(sessionId) : undefined
  }
}

function unknownSession(sessionId: unknown): JsonRpcError {
  return new JsonRpcError(AcpErrorCodes.ResourceNotFound, "Unknown session", { sessionId })
}

function authRequiredMessage(methods: readonly AcpAuthMethod[] | undefined): string {
  const names = methods?.map((method) => method.name).join(", ")
  return `The agent requires authentication${names ? ` (${names})` : ""}. Authenticate with the agent outside the IDE, then try again.`
}

function readAgentInfo(value: unknown): AcpAgentInfo | undefined {
  const record = readRecord(value)
  const name = readString(record?.name)
  if (name === undefined) return undefined
  return { name, title: readString(record?.title), version: readString(record?.version) }
}

function readAuthMethods(value: unknown): AcpAuthMethod[] {
  return (readArray(value) ?? []).flatMap((entry) => {
    const record = readRecord(entry)
    const id = readString(record?.id)
    if (id === undefined) return []
    return [{ id, name: readString(record?.name) ?? id, description: readString(record?.description) }]
  })
}

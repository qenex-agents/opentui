/**
 * An ACP agent as a child process: its JSON-RPC connection, the files it asks for, the commands
 * it runs and the sessions it keeps.
 *
 * The client owns the process. Disposing it, or a session on it, stops the agent.
 */

import { isAbsolute } from "node:path"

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
  type AcpCreateTerminalResult,
  type AcpInitializeParams,
  type AcpInitializeResult,
  type AcpMcpServer,
  type AcpNewSessionParams,
  type AcpTerminalExitStatus,
  type AcpTerminalOutputResult,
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
  /** The MCP servers the IDE gives every session, for example the ones OpenBot runs. */
  readonly mcpServers?: readonly AcpMcpServer[]
  /** How a terminal command is started. Tests substitute an in-memory process. */
  readonly spawnTerminal?: SpawnProcess
}

const INITIALIZE_TIMEOUT_MS = 30_000
const SESSION_TIMEOUT_MS = 30_000
const EXIT_TIMEOUT_MS = 1_000
const DEFAULT_OUTPUT_BYTE_LIMIT = 256 * 1024
const MAX_OUTPUT_BYTE_LIMIT = 1024 * 1024
const MAX_TERMINALS = 32

/** One command an agent runs. Its output is kept up to `limit` bytes, newest last. */
interface AcpTerminal {
  readonly sessionId: string
  readonly child: ChildProcessHandle
  readonly limit: number
  readonly finished: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  output: string
  bytes: number
  truncated: boolean
  exit: AcpTerminalExitStatus | null
}

export class AcpClient implements AcpSessionHost {
  private readonly options: AcpClientOptions
  private readonly sessions = new Map<string, AcpAgentSession>()
  private connectionValue: JsonRpcConnection | null = null
  private process: ChildProcessHandle | null = null
  private agent: AcpInitializeResult | null = null
  private starting: Promise<void> | null = null
  private disposal: Promise<void> | null = null
  private disposed = false
  private readonly terminals = new Map<string, AcpTerminal>()
  private nextTerminalId = 1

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
    const params: AcpNewSessionParams = { cwd: this.options.cwd, mcpServers: this.options.mcpServers ?? [] }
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
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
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
    this.closeTerminals()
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
      case "terminal/create":
        return this.createTerminal(params)
      case "terminal/output": {
        const { terminal } = this.terminalFor(params)
        const result: AcpTerminalOutputResult = { output: terminal.output, truncated: terminal.truncated }
        return terminal.exit === null ? result : { ...result, exitStatus: terminal.exit }
      }
      case "terminal/wait_for_exit":
        return this.waitForTerminalExit(params)
      case "terminal/kill": {
        this.terminalFor(params).terminal.child.kill()
        return null
      }
      case "terminal/release": {
        const { id, terminal } = this.terminalFor(params)
        terminal.child.kill()
        this.terminals.delete(id)
        return null
      }
      default:
        throw new JsonRpcError(JsonRpcErrorCodes.MethodNotFound, `Unsupported method ${method}`)
    }
  }

  /** Starts a command for the agent. Its output is streamed into a bounded buffer. */
  private createTerminal(params: unknown): AcpCreateTerminalResult {
    const record = readRecord(params)
    const sessionId = readString(record?.sessionId)
    if (sessionId === undefined || !this.sessions.has(sessionId)) throw unknownSession(record?.sessionId)
    const command = readString(record?.command)
    if (command === undefined || command === "") {
      throw new JsonRpcError(JsonRpcErrorCodes.InvalidParams, "terminal/create needs a command")
    }
    if (this.terminals.size >= MAX_TERMINALS) {
      throw new JsonRpcError(JsonRpcErrorCodes.InvalidParams, `The agent already has ${MAX_TERMINALS} terminals`)
    }
    const args = readTerminalArgs(record?.args)
    const env = readTerminalEnv(record?.env)
    const cwd = readTerminalCwd(record?.cwd, this.options.cwd)
    const limit = outputLimit(readNumber(record?.outputByteLimit))
    const child = (this.options.spawnTerminal ?? spawnProcess)(command, args, {
      cwd,
      env: env === undefined ? process.env : { ...process.env, ...env },
    })
    const decoder = new TextDecoder()
    const finished = Promise.all([child.exited, drained(child.stdout), drained(child.stderr)]).then(
      ([status]) => status,
    )
    const terminal: AcpTerminal = {
      sessionId,
      child,
      limit,
      finished,
      output: "",
      bytes: 0,
      truncated: false,
      exit: null,
    }
    const terminalId = `terminal-${this.nextTerminalId++}`
    this.terminals.set(terminalId, terminal)
    const append = (chunk: Uint8Array) => this.appendTerminal(terminal, decoder.decode(chunk, { stream: true }))
    child.stdout.onData(append)
    child.stderr.onData(append)
    void finished.then(
      (status) => {
        this.appendTerminal(terminal, decoder.decode())
        terminal.exit = { exitCode: status.code, signal: status.signal }
      },
      (error: unknown) => this.log(`terminal ${terminalId} could not run: ${errorMessage(error)}`),
    )
    return { terminalId }
  }

  private terminalFor(params: unknown): { id: string; terminal: AcpTerminal } {
    const record = readRecord(params)
    const sessionId = readString(record?.sessionId)
    if (sessionId === undefined || !this.sessions.has(sessionId)) throw unknownSession(record?.sessionId)
    const id = readString(record?.terminalId)
    const terminal = id === undefined ? undefined : this.terminals.get(id)
    if (id === undefined || terminal === undefined || terminal.sessionId !== sessionId) {
      throw new JsonRpcError(AcpErrorCodes.ResourceNotFound, "Unknown terminal", { terminalId: id })
    }
    return { id, terminal }
  }

  private async waitForTerminalExit(params: unknown): Promise<AcpTerminalExitStatus> {
    const { terminal } = this.terminalFor(params)
    if (terminal.exit !== null) return terminal.exit
    try {
      const status = await terminal.finished
      terminal.exit ??= { exitCode: status.code, signal: status.signal }
      return terminal.exit
    } catch (error) {
      throw new JsonRpcError(JsonRpcErrorCodes.InternalError, `The terminal could not run: ${errorMessage(error)}`)
    }
  }

  /** Appends decoded output and drops the oldest characters until the byte limit holds again. */
  private appendTerminal(terminal: AcpTerminal, text: string): void {
    if (text === "") return
    terminal.output += text
    terminal.bytes += Buffer.byteLength(text)
    if (terminal.bytes <= terminal.limit) return
    terminal.truncated = true
    const excess = terminal.bytes - terminal.limit
    let cut = 0
    let dropped = 0
    while (cut < terminal.output.length && dropped < excess) {
      const code = terminal.output.codePointAt(cut)
      if (code === undefined) break
      const size = code > 0xffff ? 2 : 1
      dropped += Buffer.byteLength(terminal.output.slice(cut, cut + size))
      cut += size
    }
    terminal.output = terminal.output.slice(cut)
    terminal.bytes -= dropped
  }

  private closeTerminals(): void {
    for (const terminal of this.terminals.values()) terminal.child.kill()
    this.terminals.clear()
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

function drained(source: { onEnd(listener: () => void): void; onError(listener: (error: unknown) => void): void }) {
  return new Promise<void>((resolve) => {
    source.onEnd(() => resolve())
    source.onError(() => resolve())
  })
}

function readTerminalArgs(value: unknown): string[] {
  if (value === undefined || value === null) return []
  const entries = readArray(value)
  if (entries === undefined || entries.some((entry) => typeof entry !== "string")) {
    throw new JsonRpcError(JsonRpcErrorCodes.InvalidParams, "terminal/create args must be an array of strings")
  }
  return entries.filter((entry): entry is string => typeof entry === "string")
}

function readTerminalEnv(value: unknown): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined
  const entries = readArray(value)
  if (entries === undefined) {
    throw new JsonRpcError(JsonRpcErrorCodes.InvalidParams, "terminal/create env must be an array")
  }
  const env: Record<string, string> = {}
  for (const entry of entries) {
    const record = readRecord(entry)
    const name = readString(record?.name)
    const variable = readString(record?.value)
    if (name === undefined || variable === undefined) {
      throw new JsonRpcError(JsonRpcErrorCodes.InvalidParams, "terminal/create env needs a name and a value")
    }
    env[name] = variable
  }
  return env
}

function readTerminalCwd(value: unknown, fallback: string): string {
  const cwd = readString(value)
  if (cwd === undefined) return fallback
  if (!isAbsolute(cwd)) {
    throw new JsonRpcError(JsonRpcErrorCodes.InvalidParams, "terminal/create cwd must be an absolute path")
  }
  return cwd
}

function outputLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return DEFAULT_OUTPUT_BYTE_LIMIT
  return Math.min(Math.floor(value), MAX_OUTPUT_BYTE_LIMIT)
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

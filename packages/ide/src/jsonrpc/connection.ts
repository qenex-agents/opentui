import { FramingError, type JsonRpcMessage, type MessageDecoder, type MessageEncoder } from "./framing.js"

/** JSON-RPC 2.0 and LSP error codes used by this client. */
export const JsonRpcErrorCodes = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  /** LSP: the server received a request before `initialize`. */
  ServerNotInitialized: -32002,
  /** LSP: the request was cancelled. */
  RequestCancelled: -32800,
  /** Implementation-defined: the connection closed before a response arrived. */
  ConnectionClosed: -32099,
} as const

/** An error that is sent to the peer as a JSON-RPC error object. */
export class JsonRpcError extends Error {
  readonly code: number
  readonly data: unknown

  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.name = "JsonRpcError"
    this.code = code
    this.data = data
  }

  toObject(): { code: number; message: string; data?: unknown } {
    return this.data === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, data: this.data }
  }
}

export function isCancellation(error: unknown): boolean {
  return error instanceof JsonRpcError && error.code === JsonRpcErrorCodes.RequestCancelled
}

/** The byte source a connection reads from. Adapters for Node streams live in `process.ts`. */
export interface MessageSource {
  onData(listener: (chunk: Uint8Array) => void): void
  onEnd(listener: () => void): void
  onError(listener: (error: unknown) => void): void
}

/** The byte sink a connection writes to. `write` may return a promise that settles once the bytes are flushed. */
export interface MessageSink {
  write(chunk: Uint8Array): void | Promise<void>
}

export interface JsonRpcConnectionOptions {
  source: MessageSource
  sink: MessageSink
  decoder: MessageDecoder
  encoder: MessageEncoder
  /** Handles a request from the peer. Return the result, or throw `JsonRpcError` to answer with an error. */
  onRequest?: (method: string, params: unknown) => unknown | Promise<unknown>
  /** Handles a notification from the peer. Notifications are delivered in wire order. */
  onNotification?: (method: string, params: unknown) => void | Promise<void>
  /** Receives protocol, handler and transport errors that are not answers to a request. */
  onError?: (error: unknown) => void
  /** Called once when the connection closes, after pending requests have been rejected. */
  onClose?: (reason: string) => void
}

export interface RequestOptions {
  /** Aborts the request. `onCancel` is told to notify the peer; the request rejects with `RequestCancelled`. */
  signal?: AbortSignal
  timeoutMs?: number
  /** Sends the transport's cancellation notification for `id` (LSP: `$/cancelRequest`). */
  onCancel?: (id: number) => void
}

interface PendingRequest {
  readonly method: string
  readonly resolve: (value: unknown) => void
  readonly reject: (error: unknown) => void
  readonly cleanup: () => void
}

/**
 * A JSON-RPC 2.0 peer. Both sides may send requests, notifications and responses.
 *
 * Writes are serialized, notifications are handled in wire order, and requests from the
 * peer are handled concurrently. A response is delivered after the notifications that
 * preceded it. Closing rejects every pending request.
 */
export class JsonRpcConnection {
  private readonly options: JsonRpcConnectionOptions
  private readonly pending = new Map<number, PendingRequest>()
  private nextId = 1
  /** The write in flight, or null while the sink is idle. */
  private writeTail: Promise<void> | null = null
  private notificationChain: Promise<void> = Promise.resolve()
  private closedFlag = false
  private closeReason = ""
  private readonly closePromise: Promise<void>
  private resolveClosed!: () => void

  constructor(options: JsonRpcConnectionOptions) {
    this.options = options
    this.closePromise = new Promise<void>((resolve) => {
      this.resolveClosed = resolve
    })

    options.source.onData((chunk) => this.receive(chunk))
    options.source.onEnd(() => this.close("peer closed the stream"))
    options.source.onError((error) => {
      this.report(error)
      this.close("stream error")
    })
  }

  get isClosed(): boolean {
    return this.closedFlag
  }

  /** Resolves once the connection has closed. */
  get closed(): Promise<void> {
    return this.closePromise
  }

  async request<T = unknown>(method: string, params?: unknown, options: RequestOptions = {}): Promise<T> {
    if (this.closedFlag) {
      throw new JsonRpcError(JsonRpcErrorCodes.ConnectionClosed, `Connection closed: ${this.closeReason}`)
    }
    if (options.signal?.aborted) {
      throw new JsonRpcError(JsonRpcErrorCodes.RequestCancelled, `Request ${method} was cancelled`)
    }

    const id = this.nextId++
    return await new Promise<T>((resolve, reject) => {
      const cleanup = () => {
        this.pending.delete(id)
        options.signal?.removeEventListener("abort", onAbort)
        if (timer !== undefined) clearTimeout(timer)
      }
      const onAbort = () => {
        cleanup()
        this.sendCancel(id, options)
        reject(new JsonRpcError(JsonRpcErrorCodes.RequestCancelled, `Request ${method} was cancelled`))
      }
      const timer =
        options.timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              cleanup()
              this.sendCancel(id, options)
              reject(new JsonRpcError(JsonRpcErrorCodes.RequestCancelled, `Request ${method} timed out`))
            }, options.timeoutMs)

      this.pending.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        cleanup,
      })
      options.signal?.addEventListener("abort", onAbort, { once: true })

      this.write({ jsonrpc: "2.0", id, method, params }).catch((error) => {
        if (!this.pending.has(id)) return
        cleanup()
        reject(error)
      })
    })
  }

  notify(method: string, params?: unknown): void {
    if (this.closedFlag) return
    this.write({ jsonrpc: "2.0", method, params }).catch((error) => this.report(error))
  }

  /** Closes the connection. Pending requests reject with `ConnectionClosed`; the sink is not closed. */
  close(reason = "closed"): void {
    if (this.closedFlag) return
    this.closedFlag = true
    this.closeReason = reason

    const failure = new JsonRpcError(JsonRpcErrorCodes.ConnectionClosed, `Connection closed: ${reason}`)
    for (const [id, request] of [...this.pending]) {
      this.pending.delete(id)
      request.cleanup()
      request.reject(failure)
    }

    this.options.onClose?.(reason)
    this.resolveClosed()
  }

  private sendCancel(id: number, options: RequestOptions): void {
    if (this.closedFlag) return
    try {
      options.onCancel?.(id)
    } catch (error) {
      this.report(error)
    }
  }

  /**
   * Writes one message. An idle sink receives it synchronously; while a write is in
   * flight the next one waits, so bytes reach the peer in call order.
   */
  private write(message: JsonRpcMessage): Promise<void> {
    const bytes = this.options.encoder(message)
    const send = (): void | Promise<void> => this.options.sink.write(bytes)

    if (this.writeTail === null) {
      let written: void | Promise<void>
      try {
        written = send()
      } catch (error) {
        return this.failWrite(error)
      }
      if (!(written instanceof Promise)) return Promise.resolve()
      this.writeTail = this.trackWrite(written)
      return written
    }

    const written = this.writeTail.then(send)
    this.writeTail = this.trackWrite(written)
    return written
  }

  /** Returns a promise that never rejects and clears the tail once `written` settles. */
  private trackWrite(written: Promise<void>): Promise<void> {
    const settled: Promise<void> = written.then(
      () => {
        if (this.writeTail === settled) this.writeTail = null
      },
      (error: unknown) => {
        if (this.writeTail === settled) this.writeTail = null
        this.report(error)
        this.close("write failed")
      },
    )
    return settled
  }

  private failWrite(error: unknown): Promise<void> {
    this.report(error)
    this.close("write failed")
    return Promise.reject(error)
  }

  private receive(chunk: Uint8Array): void {
    if (this.closedFlag) return
    let messages: JsonRpcMessage[]
    try {
      messages = this.options.decoder.push(chunk)
    } catch (error) {
      this.report(error)
      // A framing error cannot be resynchronized: the stream is no longer trustworthy.
      this.close(error instanceof FramingError ? error.message : "decode failed")
      return
    }
    for (const message of messages) this.dispatch(message)
  }

  private dispatch(message: JsonRpcMessage): void {
    const hasId = message.id !== undefined && message.id !== null
    if (message.method !== undefined) {
      if (hasId) this.handleRequest(message)
      else this.handleNotification(message)
      return
    }
    if (!hasId) {
      this.report(new Error("JSON-RPC message has neither a method nor an id"))
      return
    }
    if (typeof message.id !== "number") {
      this.report(new Error(`JSON-RPC response has an unexpected id ${JSON.stringify(message.id)}`))
      return
    }
    const request = this.pending.get(message.id)
    if (!request) {
      this.report(new Error(`JSON-RPC response for unknown request ${message.id}`))
      return
    }
    this.pending.delete(message.id)
    request.cleanup()
    // The answer is delivered after the notifications that came before it on the wire, so a
    // caller that reacts to the answer has seen everything the peer sent ahead of it.
    this.notificationChain = this.notificationChain.then(() => {
      if (message.error) {
        request.reject(new JsonRpcError(message.error.code, message.error.message, message.error.data))
      } else {
        request.resolve(message.result)
      }
    })
  }

  private handleNotification(message: JsonRpcMessage): void {
    const method = message.method!
    this.notificationChain = this.notificationChain.then(async () => {
      try {
        await this.options.onNotification?.(method, message.params)
      } catch (error) {
        this.report(error)
      }
    })
  }

  private handleRequest(message: JsonRpcMessage): void {
    const method = message.method!
    const id = message.id!
    const respond = (response: JsonRpcMessage) => {
      this.write(response).catch((error) => this.report(error))
    }

    let result: unknown
    try {
      result = this.options.onRequest?.(method, message.params)
    } catch (error) {
      this.respondWithError(respond, id, method, error)
      return
    }
    if (!(result instanceof Promise)) {
      respond({ jsonrpc: "2.0", id, result: result === undefined ? null : result })
      return
    }
    result.then(
      (value) => respond({ jsonrpc: "2.0", id, result: value === undefined ? null : value }),
      (error) => this.respondWithError(respond, id, method, error),
    )
  }

  private respondWithError(
    respond: (response: JsonRpcMessage) => void,
    id: number | string,
    method: string,
    error: unknown,
  ): void {
    if (error instanceof JsonRpcError) {
      respond({ jsonrpc: "2.0", id, error: error.toObject() })
      return
    }
    this.report(error)
    respond({
      jsonrpc: "2.0",
      id,
      error: {
        code: JsonRpcErrorCodes.InternalError,
        message: error instanceof Error ? error.message : `Request ${method} failed`,
      },
    })
  }

  private report(error: unknown): void {
    try {
      this.options.onError?.(error)
    } catch {
      // An error reporter must not take the connection down.
    }
  }
}

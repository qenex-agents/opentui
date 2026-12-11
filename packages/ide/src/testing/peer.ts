/**
 * An in-memory protocol peer for tests: it stands in for a language server or an agent
 * process, records what the client sends and lets a test answer it.
 */

import type { MessageSink, MessageSource } from "../jsonrpc/connection.js"
import {
  createContentLengthDecoder,
  createNdjsonDecoder,
  encodeContentLength,
  encodeNdjson,
  type JsonRpcMessage,
  type MessageDecoder,
} from "../jsonrpc/framing.js"
import type { ChildProcessHandle, SpawnProcess } from "../jsonrpc/process.js"

/** LSP frames with `Content-Length` headers; ACP writes one JSON value per line. */
export type PeerFraming = "ndjson" | "content-length"

class TestSource implements MessageSource {
  private readonly dataListeners: ((chunk: Uint8Array) => void)[] = []
  private readonly endListeners: (() => void)[] = []
  private readonly errorListeners: ((error: unknown) => void)[] = []

  onData(listener: (chunk: Uint8Array) => void): void {
    this.dataListeners.push(listener)
  }

  onEnd(listener: () => void): void {
    this.endListeners.push(listener)
  }

  onError(listener: (error: unknown) => void): void {
    this.errorListeners.push(listener)
  }

  emit(chunk: Uint8Array): void {
    for (const listener of [...this.dataListeners]) listener(chunk)
  }

  emitEnd(): void {
    for (const listener of [...this.endListeners]) listener()
  }

  emitError(error: unknown): void {
    for (const listener of [...this.errorListeners]) listener(error)
  }
}

export class TestPeer implements ChildProcessHandle {
  readonly pid = 4242
  readonly stdout = new TestSource()
  readonly stderr = new TestSource()
  readonly stdin: MessageSink
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>

  /** Every message the client sent, in order. */
  readonly sent: JsonRpcMessage[] = []
  /** Set once the client closed the peer's input. */
  inputClosed = false
  /** How many times the client killed the peer. */
  killed = 0
  /** Whether closing the input ends the peer, as a well-behaved server or agent does. */
  exitOnInputClose = true
  /** Receives every message the client sends. */
  onMessage: (message: JsonRpcMessage) => void = () => {}

  private readonly decoder: MessageDecoder
  private readonly encoder: (message: JsonRpcMessage) => Uint8Array
  private end!: (value: { code: number | null; signal: NodeJS.Signals | null }) => void
  private ended = false

  constructor(framing: PeerFraming) {
    this.decoder = framing === "ndjson" ? createNdjsonDecoder() : createContentLengthDecoder()
    this.encoder = framing === "ndjson" ? encodeNdjson : encodeContentLength
    this.exited = new Promise((resolve) => {
      this.end = resolve
    })
    this.stdin = {
      write: (chunk: Uint8Array) => {
        for (const message of this.decoder.push(chunk)) {
          this.sent.push(message)
          this.onMessage(message)
        }
      },
    }
  }

  /** Sends a message to the client. */
  send(message: JsonRpcMessage): void {
    this.stdout.emit(this.encoder(message))
  }

  /** Answers the client's request `id`. */
  respond(id: number | string, result: unknown): void {
    this.send({ jsonrpc: "2.0", id, result })
  }

  /** Fails the client's request `id`. */
  fail(id: number | string, code: number, message: string, data?: unknown): void {
    this.send({ jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } })
  }

  /** The client's requests for `method`, in order. */
  requests(method: string): JsonRpcMessage[] {
    return this.sent.filter((message) => message.method === method && message.id !== undefined)
  }

  /** The client's notifications for `method`, in order. */
  notifications(method: string): JsonRpcMessage[] {
    return this.sent.filter((message) => message.method === method && message.id === undefined)
  }

  /** The one request the client sent for `method`; fails when there is not exactly one. */
  request(method: string): JsonRpcMessage {
    const matches = this.requests(method)
    if (matches.length !== 1) throw new Error(`Expected one ${method} request, got ${matches.length}`)
    return matches[0]!
  }

  /** Ends the process: the client's connection sees its output end. */
  exit(code: number | null = 0): void {
    if (this.ended) return
    this.ended = true
    this.end({ code, signal: null })
    this.stdout.emitEnd()
    this.stderr.emitEnd()
  }

  kill(): void {
    this.killed++
    this.exit(null)
  }

  closeInput(): void {
    this.inputClosed = true
    if (this.exitOnInputClose) this.exit()
  }
}

/** A `spawn` function that starts `peer` whatever the client asks for. */
export function spawnPeer(peer: TestPeer): SpawnProcess {
  return () => peer
}

/** Lets every promise chain that is already resolved run to its end. */
export function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/** Waits until `condition` holds, polling often; fails instead of hanging when it never does. */
export async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for a condition")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/**
 * Captures why a promise failed, attaching the handler at once so the rejection is never
 * unhandled. Returns null when it resolves.
 *
 * `expect(promise).rejects` is not used for a promise that settles later: in Bun 1.4 it
 * blocks the caller until the promise settles, which stops the test from causing the failure.
 */
export function failureOf(promise: Promise<unknown>): Promise<Error | null> {
  return promise.then(
    () => null,
    (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
  )
}

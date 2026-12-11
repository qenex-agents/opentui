/**
 * Wire framing for JSON-RPC 2.0.
 *
 * Two transports exist in this codebase and they differ only in framing:
 * LSP frames messages with `Content-Length` headers, ACP writes one JSON value per line.
 * Both decoders are incremental: a message may be split across any number of chunks and
 * a chunk may carry any number of messages.
 */

export interface JsonRpcErrorObject {
  readonly code: number
  readonly message: string
  readonly data?: unknown
}

export interface JsonRpcMessage {
  readonly jsonrpc: "2.0"
  readonly id?: number | string | null
  readonly method?: string
  readonly params?: unknown
  readonly result?: unknown
  readonly error?: JsonRpcErrorObject
}

export interface MessageDecoder {
  /** Feeds one chunk and returns every message it completes, in wire order. */
  push(chunk: Uint8Array): JsonRpcMessage[]
}

export type MessageEncoder = (message: JsonRpcMessage) => Uint8Array

export interface LineDecoder {
  /** Feeds one chunk and returns every line it completes, in order, without the line break. */
  push(chunk: Uint8Array): Uint8Array[]
}

export interface LineDecoderOptions {
  /** Largest single line accepted, in bytes. Defaults to 64 MiB. */
  maxLineBytes?: number
}

export interface DecoderOptions {
  /** Largest single message accepted, in bytes. Defaults to 64 MiB. */
  maxMessageBytes?: number
  /** Called for a message that is framed correctly but is not valid JSON. The message is skipped. */
  onError?: (error: unknown) => void
}

/** The stream cannot be resynchronized; the connection must close. */
export class FramingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "FramingError"
  }
}

const DEFAULT_MAX_MESSAGE_BYTES = 64 * 1024 * 1024
const MAX_HEADER_BYTES = 8 * 1024
const EMPTY = new Uint8Array(0)
const LINE_FEED = 0x0a
const CARRIAGE_RETURN = 0x0d

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder("utf-8")

function concat(head: Uint8Array, tail: Uint8Array): Uint8Array {
  const joined = new Uint8Array(head.length + tail.length)
  joined.set(head, 0)
  joined.set(tail, head.length)
  return joined
}

function isJsonRpcMessage(value: unknown): value is JsonRpcMessage {
  return typeof value === "object" && value !== null && (value as { jsonrpc?: unknown }).jsonrpc === "2.0"
}

function decodeMessage(body: Uint8Array, onError: ((error: unknown) => void) | undefined): JsonRpcMessage | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(textDecoder.decode(body))
  } catch (error) {
    onError?.(error)
    return null
  }
  if (!isJsonRpcMessage(parsed)) {
    onError?.(new Error("Message is not a JSON-RPC 2.0 object"))
    return null
  }
  return parsed
}

/** Reads the `Content-Length` header from a header block. Returns null when it is missing or malformed. */
function parseContentLength(headerBytes: Uint8Array): number | null {
  let length: number | null = null
  for (const line of textDecoder.decode(headerBytes).split("\n")) {
    const colon = line.indexOf(":")
    if (colon === -1) continue
    if (line.slice(0, colon).trim().toLowerCase() !== "content-length") continue
    const value = line.slice(colon + 1).trim()
    if (!/^\d+$/.test(value)) return null
    const parsed = Number(value)
    if (length !== null && length !== parsed) return null
    length = parsed
  }
  return length
}

/**
 * Finds the blank line that ends a header block starting at `offset`.
 * Returns the offset of the blank line's line feed, or -1 while the block is incomplete.
 */
function findHeaderEnd(data: Uint8Array, offset: number): number {
  for (let index = offset; index < data.length; index++) {
    if (data[index] !== LINE_FEED) continue
    const next = data[index + 1]
    if (next === LINE_FEED) return index
    if (next === CARRIAGE_RETURN && data[index + 2] === LINE_FEED) return index
  }
  return -1
}

/** LSP framing: `Content-Length: <bytes>\r\n\r\n<body>`. */
export function createContentLengthDecoder(options: DecoderOptions = {}): MessageDecoder {
  const maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES
  let pending = EMPTY
  let bodyLength: number | null = null

  return {
    push(chunk: Uint8Array): JsonRpcMessage[] {
      const messages: JsonRpcMessage[] = []
      const data = pending.length === 0 ? chunk : concat(pending, chunk)
      let offset = 0

      for (;;) {
        if (bodyLength === null) {
          const headerEnd = findHeaderEnd(data, offset)
          if (headerEnd === -1) {
            if (data.length - offset > MAX_HEADER_BYTES) throw new FramingError("JSON-RPC header block is too large")
            break
          }
          const terminator = data[headerEnd + 1] === LINE_FEED ? 2 : 3
          const length = parseContentLength(data.subarray(offset, headerEnd))
          if (length === null) throw new FramingError("JSON-RPC header block has no valid Content-Length")
          if (length > maxMessageBytes) {
            throw new FramingError(`Content-Length ${length} exceeds the ${maxMessageBytes} byte message limit`)
          }
          bodyLength = length
          offset = headerEnd + terminator
        }
        if (data.length - offset < bodyLength) break
        const message = decodeMessage(data.subarray(offset, offset + bodyLength), options.onError)
        if (message) messages.push(message)
        offset += bodyLength
        bodyLength = null
      }

      pending = offset === data.length ? EMPTY : data.slice(offset)
      return messages
    },
  }
}

/**
 * Splits a byte stream into lines. A line may be split across any number of chunks, and
 * one chunk may carry any number of lines; empty lines are dropped. Each returned line is
 * a copy, so it stays valid after the next push.
 */
export function createLineDecoder(options: LineDecoderOptions = {}): LineDecoder {
  const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_MESSAGE_BYTES
  let pending = EMPTY

  return {
    push(chunk: Uint8Array): Uint8Array[] {
      const lines: Uint8Array[] = []
      const data = pending.length === 0 ? chunk : concat(pending, chunk)
      let lineStart = 0

      for (let index = 0; index < data.length; index++) {
        if (data[index] !== LINE_FEED) continue
        const lineEnd = index > lineStart && data[index - 1] === CARRIAGE_RETURN ? index - 1 : index
        if (lineEnd > lineStart) {
          if (lineEnd - lineStart > maxLineBytes) throw new FramingError(`Line exceeds the ${maxLineBytes} byte limit`)
          lines.push(data.slice(lineStart, lineEnd))
        }
        lineStart = index + 1
      }

      if (lineStart === data.length) {
        pending = EMPTY
      } else {
        if (data.length - lineStart > maxLineBytes)
          throw new FramingError(`Line exceeds the ${maxLineBytes} byte limit`)
        pending = data.slice(lineStart)
      }
      return lines
    },
  }
}

/** ACP framing: one JSON value per line. Empty lines are ignored. */
export function createNdjsonDecoder(options: DecoderOptions = {}): MessageDecoder {
  const lines = createLineDecoder({ maxLineBytes: options.maxMessageBytes })
  return {
    push(chunk: Uint8Array): JsonRpcMessage[] {
      const messages: JsonRpcMessage[] = []
      for (const line of lines.push(chunk)) {
        const message = decodeMessage(line, options.onError)
        if (message) messages.push(message)
      }
      return messages
    },
  }
}

export function encodeContentLength(message: JsonRpcMessage): Uint8Array {
  const body = textEncoder.encode(JSON.stringify(message))
  const header = textEncoder.encode(`Content-Length: ${body.byteLength}\r\n\r\n`)
  const framed = new Uint8Array(header.byteLength + body.byteLength)
  framed.set(header, 0)
  framed.set(body, header.byteLength)
  return framed
}

export function encodeNdjson(message: JsonRpcMessage): Uint8Array {
  return textEncoder.encode(`${JSON.stringify(message)}\n`)
}

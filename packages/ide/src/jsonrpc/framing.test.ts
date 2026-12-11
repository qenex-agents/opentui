import { describe, expect, test } from "bun:test"

import {
  FramingError,
  createContentLengthDecoder,
  createNdjsonDecoder,
  encodeContentLength,
  encodeNdjson,
  type JsonRpcMessage,
} from "./framing.js"

const encoder = new TextEncoder()

function bytes(text: string): Uint8Array {
  return encoder.encode(text)
}

function frame(body: string, headers = `Content-Length: ${encoder.encode(body).byteLength}\r\n\r\n`): Uint8Array {
  return bytes(headers + body)
}

function join(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  const joined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    joined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return joined
}

function feedAll(push: (chunk: Uint8Array) => JsonRpcMessage[], data: Uint8Array, size: number): JsonRpcMessage[] {
  const messages: JsonRpcMessage[] = []
  for (let offset = 0; offset < data.byteLength; offset += size) {
    messages.push(...push(data.subarray(offset, Math.min(data.byteLength, offset + size))))
  }
  return messages
}

describe("Content-Length framing", () => {
  test("decodes one message per frame", () => {
    const decoder = createContentLengthDecoder()
    const messages = decoder.push(frame('{"jsonrpc":"2.0","id":1,"result":null}'))
    expect(messages).toEqual([{ jsonrpc: "2.0", id: 1, result: null }])
  })

  test("decodes several messages from one chunk", () => {
    const decoder = createContentLengthDecoder()
    const data = join(frame('{"jsonrpc":"2.0","id":1,"result":1}'), frame('{"jsonrpc":"2.0","method":"ping"}'))
    expect(decoder.push(data).map((message) => message.id ?? message.method)).toEqual([1, "ping"])
  })

  test("reassembles a message split at every byte boundary", () => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "héllo", params: { text: "wörld ✓" } })
    const data = frame(body)
    for (let size = 1; size <= data.byteLength; size++) {
      const decoder = createContentLengthDecoder()
      expect(feedAll((chunk) => decoder.push(chunk), data, size)).toEqual([JSON.parse(body)])
    }
  })

  test("counts Content-Length in bytes, not characters", () => {
    const body = '{"jsonrpc":"2.0","id":1,"result":"日本語"}'
    const encoded = encodeContentLength({ jsonrpc: "2.0", id: 1, result: "日本語" })
    const header = `Content-Length: ${encoder.encode(body).byteLength}\r\n\r\n`
    expect(new TextDecoder().decode(encoded)).toBe(header + body)

    const decoder = createContentLengthDecoder()
    expect(decoder.push(encoded)).toEqual([JSON.parse(body)])
  })

  test("accepts header names in any case, extra headers and bare LF line endings", () => {
    const body = '{"jsonrpc":"2.0","id":2,"result":true}'
    const decoder = createContentLengthDecoder()
    const headers = `content-type: application/vscode-jsonrpc; charset=utf-8\nContent-length: ${body.length}\n\n`
    expect(decoder.push(bytes(headers + body))).toEqual([JSON.parse(body)])
  })

  test("keeps a partial header block and a partial body for the next chunk", () => {
    const decoder = createContentLengthDecoder()
    const data = frame('{"jsonrpc":"2.0","id":3,"result":"ok"}')
    const headerLength = data.indexOf(0x0d)
    expect(decoder.push(data.subarray(0, headerLength + 2))).toEqual([])
    expect(decoder.push(data.subarray(headerLength + 2, data.byteLength - 1))).toEqual([])
    expect(decoder.push(data.subarray(data.byteLength - 1))).toEqual([{ jsonrpc: "2.0", id: 3, result: "ok" }])
  })

  test("skips a malformed body and reports it", () => {
    const errors: unknown[] = []
    const decoder = createContentLengthDecoder({ onError: (error) => errors.push(error) })
    const data = join(frame("{not json"), frame('{"jsonrpc":"2.0","id":4,"result":null}'))
    expect(decoder.push(data)).toEqual([{ jsonrpc: "2.0", id: 4, result: null }])
    expect(errors).toHaveLength(1)
  })

  test("skips a JSON value that is not a JSON-RPC 2.0 object", () => {
    const errors: unknown[] = []
    const decoder = createContentLengthDecoder({ onError: (error) => errors.push(error) })
    expect(decoder.push(frame('{"id":1,"result":null}'))).toEqual([])
    expect(errors).toHaveLength(1)
  })

  test("rejects a frame without a valid Content-Length", () => {
    const decoder = createContentLengthDecoder()
    expect(() => decoder.push(bytes("Content-Type: text/plain\r\n\r\n{}"))).toThrow(FramingError)
    expect(() => decoder.push(bytes("Content-Length: 12x\r\n\r\n{}"))).toThrow(FramingError)
    expect(() => decoder.push(bytes("Content-Length: 1\r\nContent-Length: 2\r\n\r\n{}"))).toThrow(FramingError)
  })

  test("rejects an oversized body, an oversized header block and an oversized message", () => {
    const small = createContentLengthDecoder({ maxMessageBytes: 8 })
    expect(() => small.push(bytes("Content-Length: 9\r\n\r\n{}"))).toThrow(FramingError)

    const decoder = createContentLengthDecoder()
    expect(() => decoder.push(bytes(`X-Pad: ${"a".repeat(9000)}\r\n`))).toThrow(FramingError)

    const huge = createContentLengthDecoder({ maxMessageBytes: 1024 })
    expect(() => huge.push(bytes("Content-Length: 999999999999\r\n\r\n"))).toThrow(FramingError)
  })

  test("round-trips through the encoder", () => {
    const message: JsonRpcMessage = { jsonrpc: "2.0", id: "abc", method: "x", params: [1, "two", null] }
    const decoder = createContentLengthDecoder()
    expect(decoder.push(encodeContentLength(message))).toEqual([message])
  })
})

describe("NDJSON framing", () => {
  test("decodes one message per line", () => {
    const decoder = createNdjsonDecoder()
    const data = bytes('{"jsonrpc":"2.0","id":1,"result":1}\n{"jsonrpc":"2.0","method":"ping"}\n')
    expect(decoder.push(data)).toEqual([
      { jsonrpc: "2.0", id: 1, result: 1 },
      { jsonrpc: "2.0", method: "ping" },
    ])
  })

  test("reassembles a line split at every byte boundary", () => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "héllo", params: { text: "wörld ✓" } })
    const data = bytes(body + "\n")
    for (let size = 1; size <= data.byteLength; size++) {
      const decoder = createNdjsonDecoder()
      expect(feedAll((chunk) => decoder.push(chunk), data, size)).toEqual([JSON.parse(body)])
    }
  })

  test("ignores empty lines and a trailing CRLF", () => {
    const decoder = createNdjsonDecoder()
    const data = bytes('\r\n{"jsonrpc":"2.0","id":1,"result":null}\r\n\n{"jsonrpc":"2.0","id":2,"result":null}\r\n')
    expect(decoder.push(data).map((message) => message.id)).toEqual([1, 2])
  })

  test("keeps an unterminated line for the next chunk", () => {
    const decoder = createNdjsonDecoder()
    expect(decoder.push(bytes('{"jsonrpc":"2.0","id":1,'))).toEqual([])
    expect(decoder.push(bytes('"result":null}'))).toEqual([])
    expect(decoder.push(bytes("\n"))).toEqual([{ jsonrpc: "2.0", id: 1, result: null }])
  })

  test("skips a malformed line and reports it", () => {
    const errors: unknown[] = []
    const decoder = createNdjsonDecoder({ onError: (error) => errors.push(error) })
    const data = bytes('not json\n{"jsonrpc":"2.0","id":1,"result":null}\n')
    expect(decoder.push(data)).toEqual([{ jsonrpc: "2.0", id: 1, result: null }])
    expect(errors).toHaveLength(1)
  })

  test("rejects a line over the size limit", () => {
    const decoder = createNdjsonDecoder({ maxMessageBytes: 16 })
    expect(() => decoder.push(bytes("x".repeat(17)))).toThrow(FramingError)
    expect(() => decoder.push(bytes(`${"x".repeat(17)}\n`))).toThrow(FramingError)
  })

  test("round-trips through the encoder", () => {
    const message: JsonRpcMessage = { jsonrpc: "2.0", id: 1, method: "x", params: { a: "line\nbreak" } }
    const decoder = createNdjsonDecoder()
    expect(decoder.push(encodeNdjson(message))).toEqual([message])
  })
})

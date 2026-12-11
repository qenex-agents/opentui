import { describe, expect, test } from "bun:test"

import {
  JsonRpcConnection,
  JsonRpcError,
  JsonRpcErrorCodes,
  isCancellation,
  type JsonRpcConnectionOptions,
  type MessageSink,
  type MessageSource,
} from "./connection.js"
import { FramingError, createContentLengthDecoder, encodeContentLength, type JsonRpcMessage } from "./framing.js"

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

  send(message: JsonRpcMessage): void {
    const chunk = encodeContentLength(message)
    for (const listener of this.dataListeners) listener(chunk)
  }

  sendBytes(chunk: Uint8Array): void {
    for (const listener of this.dataListeners) listener(chunk)
  }

  end(): void {
    for (const listener of this.endListeners) listener()
  }

  fail(error: unknown): void {
    for (const listener of this.errorListeners) listener(error)
  }
}

class TestSink implements MessageSink {
  readonly written: Uint8Array[] = []
  /** When set, each write waits for this promise before resolving. */
  gate: Promise<void> | null = null
  failWith: Error | null = null

  write(chunk: Uint8Array): void | Promise<void> {
    if (this.failWith) return Promise.reject(this.failWith)
    this.written.push(chunk)
    return this.gate ?? undefined
  }

  get messages(): JsonRpcMessage[] {
    const decoder = createContentLengthDecoder()
    return this.written.flatMap((chunk) => decoder.push(chunk))
  }
}

function setup(overrides: Partial<JsonRpcConnectionOptions> = {}) {
  const source = new TestSource()
  const sink = new TestSink()
  const errors: unknown[] = []
  const closes: string[] = []
  const connection = new JsonRpcConnection({
    source,
    sink,
    decoder: createContentLengthDecoder(),
    encoder: encodeContentLength,
    onError: (error) => errors.push(error),
    onClose: (reason) => closes.push(reason),
    ...overrides,
  })
  return { source, sink, errors, closes, connection }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe("JsonRpcConnection requests", () => {
  test("sends a request and resolves with the result", async () => {
    const { source, sink, connection } = setup()
    const pending = connection.request<{ ok: boolean }>("initialize", { rootUri: "file:///w" })

    expect(sink.messages).toEqual([{ jsonrpc: "2.0", id: 1, method: "initialize", params: { rootUri: "file:///w" } }])
    source.send({ jsonrpc: "2.0", id: 1, result: { ok: true } })

    await expect(pending).resolves.toEqual({ ok: true })
    expect(connection.isClosed).toBe(false)
  })

  test("uses a fresh id for every request", async () => {
    const { source, sink, connection } = setup()
    const first = connection.request("a")
    const second = connection.request("b")
    expect(sink.messages.map((message) => [message.id, message.method])).toEqual([
      [1, "a"],
      [2, "b"],
    ])
    source.send({ jsonrpc: "2.0", id: 2, result: "second" })
    source.send({ jsonrpc: "2.0", id: 1, result: "first" })
    await expect(Promise.all([first, second])).resolves.toEqual(["first", "second"])
  })

  test("rejects with the peer's error code, message and data", async () => {
    const { source, connection } = setup()
    const pending = connection.request("hover")
    source.send({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "bad position", data: { line: 3 } } })

    const error = await pending.catch((error: unknown) => error)
    expect(error).toBeInstanceOf(JsonRpcError)
    expect((error as JsonRpcError).code).toBe(-32602)
    expect((error as JsonRpcError).message).toBe("bad position")
    expect((error as JsonRpcError).data).toEqual({ line: 3 })
  })

  test("reports a response for an unknown id without disturbing pending requests", async () => {
    const { source, errors, connection } = setup()
    const pending = connection.request("slow")
    source.send({ jsonrpc: "2.0", id: 99, result: null })
    expect(errors).toHaveLength(1)
    source.send({ jsonrpc: "2.0", id: 1, result: "done" })
    await expect(pending).resolves.toBe("done")
  })

  test("cancels a request when its signal aborts", async () => {
    const { sink, connection } = setup()
    const controller = new AbortController()
    const cancelled: number[] = []
    const pending = connection.request(
      "completion",
      { textDocument: {} },
      {
        signal: controller.signal,
        onCancel: (id) => cancelled.push(id),
      },
    )

    controller.abort()
    const error = await pending.catch((error: unknown) => error)
    expect(isCancellation(error)).toBe(true)
    expect(cancelled).toEqual([1])
    expect(sink.messages.map((message) => message.method)).toEqual(["completion"])
  })

  test("does not send a request whose signal is already aborted", async () => {
    const { sink, connection } = setup()
    await expect(connection.request("x", undefined, { signal: AbortSignal.abort() })).rejects.toMatchObject({
      code: JsonRpcErrorCodes.RequestCancelled,
    })
    expect(sink.written).toHaveLength(0)
  })

  test("ignores an abort that arrives after the response", async () => {
    const { source, connection } = setup()
    const controller = new AbortController()
    const cancelled: number[] = []
    const pending = connection.request("x", undefined, {
      signal: controller.signal,
      onCancel: (id) => cancelled.push(id),
    })
    source.send({ jsonrpc: "2.0", id: 1, result: 1 })
    await expect(pending).resolves.toBe(1)
    controller.abort()
    expect(cancelled).toEqual([])
  })

  test("times out a request and tells the peer to cancel it", async () => {
    const { connection } = setup()
    const cancelled: number[] = []
    const error = await connection
      .request("slow", undefined, { timeoutMs: 5, onCancel: (id) => cancelled.push(id) })
      .catch((error: unknown) => error)
    expect(isCancellation(error)).toBe(true)
    expect((error as JsonRpcError).message).toContain("timed out")
    expect(cancelled).toEqual([1])
  })
})

describe("JsonRpcConnection notifications", () => {
  test("sends notifications without an id", () => {
    const { sink, connection } = setup()
    connection.notify("initialized", {})
    connection.notify("exit")
    expect(sink.messages).toEqual([
      { jsonrpc: "2.0", method: "initialized", params: {} },
      { jsonrpc: "2.0", method: "exit" },
    ])
  })

  test("delivers incoming notifications in wire order even when handlers are slow", async () => {
    const handled: string[] = []
    const { source, connection } = setup({
      onNotification: async (method) => {
        if (method === "first") await tick()
        handled.push(method)
      },
    })
    source.send({ jsonrpc: "2.0", method: "first" })
    source.send({ jsonrpc: "2.0", method: "second" })
    source.send({ jsonrpc: "2.0", method: "third" })
    await tick()
    await tick()
    expect(handled).toEqual(["first", "second", "third"])
    connection.close()
  })

  test("delivers a response after the notifications that preceded it", async () => {
    const handled: string[] = []
    const { source, connection } = setup({
      onNotification: (method) => {
        handled.push(method)
      },
    })
    const pending = connection.request("session/prompt")
    source.send({ jsonrpc: "2.0", method: "update/1" })
    source.send({ jsonrpc: "2.0", method: "update/2" })
    source.send({ jsonrpc: "2.0", method: "update/3" })
    source.send({ jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } })

    await expect(pending).resolves.toEqual({ stopReason: "end_turn" })
    // The caller that reacts to the answer has seen every update the peer sent before it.
    expect(handled).toEqual(["update/1", "update/2", "update/3"])
    connection.close()
  })

  test("reports a throwing notification handler and keeps the connection usable", async () => {
    const errors: unknown[] = []
    const { source, connection } = setup({
      onError: (error) => errors.push(error),
      onNotification: (method) => {
        if (method === "boom") throw new Error("handler failed")
      },
    })
    source.send({ jsonrpc: "2.0", method: "boom" })
    source.send({ jsonrpc: "2.0", method: "fine" })
    await tick()
    expect(errors).toHaveLength(1)
    expect(connection.isClosed).toBe(false)
  })
})

describe("JsonRpcConnection incoming requests", () => {
  test("answers with the handler's result", async () => {
    const { source, sink } = setup({
      onRequest: (method, params) => ({ method, params }),
    })
    source.send({ jsonrpc: "2.0", id: "srv-1", method: "workspace/configuration", params: { items: [] } })
    await tick()
    expect(sink.messages).toEqual([
      { jsonrpc: "2.0", id: "srv-1", result: { method: "workspace/configuration", params: { items: [] } } },
    ])
  })

  test("answers null when no handler is installed", async () => {
    const { source, sink } = setup()
    source.send({ jsonrpc: "2.0", id: 5, method: "unknown" })
    await tick()
    expect(sink.messages).toEqual([{ jsonrpc: "2.0", id: 5, result: null }])
  })

  test("answers an async handler after it settles", async () => {
    const gate = deferred<string>()
    const { source, sink } = setup({ onRequest: () => gate.promise })
    source.send({ jsonrpc: "2.0", id: 6, method: "fs/read_text_file" })
    await tick()
    expect(sink.messages).toHaveLength(0)
    gate.resolve("contents")
    await tick()
    expect(sink.messages).toEqual([{ jsonrpc: "2.0", id: 6, result: "contents" }])
  })

  test("forwards a JsonRpcError thrown by a handler", async () => {
    const { source, sink } = setup({
      onRequest: () => {
        throw new JsonRpcError(JsonRpcErrorCodes.InvalidParams, "path outside the workspace", { path: "/etc/passwd" })
      },
    })
    source.send({ jsonrpc: "2.0", id: 7, method: "fs/read_text_file" })
    await tick()
    expect(sink.messages).toEqual([
      {
        jsonrpc: "2.0",
        id: 7,
        error: {
          code: JsonRpcErrorCodes.InvalidParams,
          message: "path outside the workspace",
          data: { path: "/etc/passwd" },
        },
      },
    ])
  })

  test("turns an unexpected handler failure into an internal error and reports it", async () => {
    const { source, sink, errors } = setup({
      onRequest: () => {
        throw new TypeError("undefined is not a function")
      },
    })
    source.send({ jsonrpc: "2.0", id: 8, method: "terminal/create" })
    await tick()
    expect(sink.messages).toEqual([
      {
        jsonrpc: "2.0",
        id: 8,
        error: { code: JsonRpcErrorCodes.InternalError, message: "undefined is not a function" },
      },
    ])
    expect(errors).toHaveLength(1)
  })

  test("handles requests from the peer concurrently", async () => {
    const first = deferred<string>()
    const second = deferred<string>()
    const { source, sink } = setup({
      onRequest: (method) => (method === "first" ? first.promise : second.promise),
    })
    source.send({ jsonrpc: "2.0", id: 1, method: "first" })
    source.send({ jsonrpc: "2.0", id: 2, method: "second" })
    second.resolve("two")
    await tick()
    expect(sink.messages).toEqual([{ jsonrpc: "2.0", id: 2, result: "two" }])
    first.resolve("one")
    await tick()
    expect(sink.messages.map((message) => message.id)).toEqual([2, 1])
  })
})

describe("JsonRpcConnection lifecycle", () => {
  test("serializes writes through a slow sink", async () => {
    const { source, sink, connection } = setup()
    const gate = deferred<void>()
    sink.gate = gate.promise

    const pending = connection.request("one")
    connection.notify("two")
    await tick()
    expect(sink.written).toHaveLength(1)

    gate.resolve()
    await tick()
    expect(sink.messages.map((message) => message.method)).toEqual(["one", "two"])
    source.send({ jsonrpc: "2.0", id: 1, result: null })
    await expect(pending).resolves.toBeNull()
  })

  test("rejects pending and later requests when closed", async () => {
    const { connection, closes } = setup()
    const pending = connection.request("slow")
    connection.close("shutting down")

    await expect(pending).rejects.toMatchObject({ code: JsonRpcErrorCodes.ConnectionClosed })
    await expect(connection.request("later")).rejects.toMatchObject({ code: JsonRpcErrorCodes.ConnectionClosed })
    expect(connection.isClosed).toBe(true)
    await expect(connection.closed).resolves.toBeUndefined()
    expect(closes).toEqual(["shutting down"])

    connection.close("again")
    expect(closes).toHaveLength(1)
  })

  test("does not send notifications after closing", () => {
    const { sink, connection } = setup()
    connection.close()
    connection.notify("ignored")
    expect(sink.written).toHaveLength(0)
  })

  test("closes when the source ends or fails", async () => {
    const ended = setup()
    const pending = ended.connection.request("slow")
    ended.source.end()
    await expect(pending).rejects.toMatchObject({ code: JsonRpcErrorCodes.ConnectionClosed })
    expect(ended.closes).toEqual(["peer closed the stream"])

    const failed = setup()
    const failure = new Error("EPIPE")
    failed.source.fail(failure)
    expect(failed.errors).toEqual([failure])
    expect(failed.connection.isClosed).toBe(true)
  })

  test("closes on an unrecoverable framing error", async () => {
    const { source, errors, connection } = setup()
    source.sendBytes(new TextEncoder().encode("Content-Length: nope\r\n\r\n"))
    expect(connection.isClosed).toBe(true)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toBeInstanceOf(FramingError)
  })

  test("closes when the sink fails", async () => {
    const { sink, errors, connection } = setup()
    sink.failWith = new Error("EPIPE")
    await expect(connection.request("x")).rejects.toMatchObject({ code: JsonRpcErrorCodes.ConnectionClosed })
    expect(connection.isClosed).toBe(true)
    expect(errors).toHaveLength(1)
  })

  test("ignores input that arrives after closing", () => {
    const handled: string[] = []
    const { source, connection } = setup({ onNotification: (method) => void handled.push(method) })
    connection.close()
    source.send({ jsonrpc: "2.0", method: "late" })
    expect(handled).toEqual([])
  })
})

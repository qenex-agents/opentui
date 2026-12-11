/**
 * An in-memory QENEX agent for tests: it serves the session routes from a `fetch` stand-in
 * and hands the test one session stream to push events onto.
 */

import type { QenexFetch } from "../qenex/stream.js"

export interface RecordedRequest {
  readonly method: string
  readonly url: string
  readonly headers: Headers
  readonly body: unknown
}

const encoder = new TextEncoder()

export class TestQenexServer {
  /** Every request the client made, in order. */
  readonly requests: RecordedRequest[] = []
  /** The URLs of the stream connections the client opened, in order. */
  readonly streams: string[] = []
  /** The version header the stream announces. */
  streamVersion = "27"
  /** Makes the next request fail with this status and body instead of being served. */
  failWith: { status: number; body: string } | undefined
  /** Delays every request except the stream by this long, so events can overtake a response. */
  responseDelayMs = 0

  private controller: ReadableStreamDefaultController<Uint8Array> | undefined
  private deliveries = 0

  readonly fetch: QenexFetch = async (url, init) => {
    const method = init.method ?? "GET"
    const headers = new Headers(init.headers)
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined
    this.requests.push({ method, url, headers, body })

    const failure = this.failWith
    this.failWith = undefined
    if (failure) return new Response(failure.body, { status: failure.status })

    const path = new URL(url).pathname
    if (path.endsWith("/stream")) {
      this.streams.push(url)
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => {
          this.controller = controller
        },
      })
      return new Response(stream, { status: 200, headers: { "x-eve-stream-version": this.streamVersion } })
    }

    if (this.responseDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.responseDelayMs))
    if (path === "/eve/v1/session") return json({ sessionId: "sess_1", inbox: "inbox-0" })
    if (path === "/eve/v1/session/sess_1") {
      const deliveryId = `d${++this.deliveries}`
      return json({ sessionId: "sess_1", deliveryId, inbox: `inbox-${this.deliveries}` })
    }
    if (path === "/eve/v1/session/sess_1/cancel") return json({ ok: true, sessionId: "sess_1", status: "accepted" })
    if (path === "/eve/v1/session/sess_1/end") return json({ ok: true, sessionId: "sess_1", deliveryId: "d-end" })
    return new Response("Not found", { status: 404 })
  }

  /** Sends one line on the current stream. */
  push(line: unknown): void {
    if (!this.controller) throw new Error("The session stream is not open yet")
    this.controller.enqueue(encoder.encode(`${JSON.stringify(line)}\n`))
  }

  /** Sends one commit line with the given facts. */
  commit(...facts: readonly unknown[]): void {
    this.push({ at: new Date().toISOString(), facts })
  }

  /** Sends one progress record. */
  progress(event: unknown): void {
    this.push({ progress: event })
  }

  /** Ends the current stream without `stream.ended`, as a dropped connection does. */
  drop(): void {
    this.controller?.close()
    this.controller = undefined
  }

  /** The last request the client made. */
  get lastRequest(): RecordedRequest | undefined {
    return this.requests.at(-1)
  }
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } })
}

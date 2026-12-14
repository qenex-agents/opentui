/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 QENEX LTD
 */

/**
 * Follows a session's event stream.
 *
 * The stream is newline-delimited JSON. Each connection attempt resumes at the position
 * the previous one reached, so a dropped connection, an ended lease or an idle connection
 * loses nothing. A failure that is not worth retrying, such as a refused login or a stream
 * format this client does not read, ends the follower with an error.
 */

import { errorMessage } from "../json.js"
import {
  EVE_STREAM_VERSION,
  EVE_STREAM_VERSION_HEADER,
  QenexHttpError,
  classifyLine,
  toEvent,
  type EveEvent,
} from "./protocol.js"

/** The fetch used for a request. Tests substitute one. */
export type QenexFetch = (url: string, init: RequestInit) => Promise<Response>

export interface SessionStreamOptions {
  /** The stream URL, without a query string. */
  readonly url: string
  /** Headers for every connection attempt, including credentials. */
  readonly headers: () => Headers
  /** Stops following. The follower returns without an error. */
  readonly signal: AbortSignal
  /** Receives every committed fact and progress record, in stream order. */
  readonly onEvent: (event: EveEvent) => void
  readonly onLog?: (text: string) => void
  readonly fetch?: QenexFetch
  /** How long a connection may be silent before it is treated as dropped. Defaults to 30 seconds. */
  readonly idleTimeoutMs?: number
}

const DEFAULT_IDLE_TIMEOUT_MS = 30_000
const RECONNECT_BASE_MS = 250
const RECONNECT_MAX_MS = 5_000
/** Consecutive failures without progress before the stream is given up on. */
const MAX_ATTEMPTS = 12
/** Statuses worth retrying: the session may not be active yet, or the agent may be restarting. */
const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([404, 409, 425, 500, 502, 503, 504])
const DISCONNECT_PATTERN =
  /abort|cancel|disconnect|premature close|socket|terminated|network|fetch failed|load failed|stream was idle/i

/** Whether a failure is a dropped connection rather than an answer that will not change. */
function isDisconnect(error: unknown): boolean {
  if (error instanceof QenexHttpError) return RETRYABLE_STATUSES.has(error.status)
  if (!(error instanceof Error)) return false
  return error.name === "AbortError" || error.name === "TimeoutError" || DISCONNECT_PATTERN.test(error.message)
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

/**
 * Reads once, giving up when nothing arrives within `idleTimeoutMs` or when the follower
 * is stopped. A stop is noticed whatever the stream does, so it never waits on a read
 * that only a real connection would abort.
 */
async function readOnce<T>(
  read: () => Promise<T>,
  idleTimeoutMs: number,
  drop: () => void,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) throw new Error("The session stream was stopped")
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          drop()
          reject(new Error("The session stream was idle"))
        }, idleTimeoutMs)
        onAbort = () => reject(new Error("The session stream was stopped"))
        signal.addEventListener("abort", onAbort, { once: true })
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort)
  }
}

/**
 * Follows the stream until the signal aborts, the agent ends the stream, or the stream
 * fails in a way that is not worth retrying.
 */
export async function followSessionStream(options: SessionStreamOptions): Promise<void> {
  const doFetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init))
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  /** The position of the next line to read. */
  let index = 0
  let delayMs = RECONNECT_BASE_MS
  let attempts = 0

  while (!options.signal.aborted) {
    let leaseEnded = false
    let ended = false
    let lastError: unknown
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    const attempt = new AbortController()

    const emit = (value: unknown): void => {
      const event = toEvent(value)
      if (!event) return
      try {
        options.onEvent(event)
      } catch (error) {
        options.onLog?.(`dropped an event: ${errorMessage(error)}`)
      }
    }

    /** Applies one line and returns the position after it. */
    const apply = (line: string): void => {
      attempts = 0
      let value: unknown
      try {
        value = JSON.parse(line)
      } catch {
        index++
        return
      }
      const classified = classifyLine(value)
      switch (classified.kind) {
        case "transport":
          if (classified.record.$eve === "position") index = Math.max(index, classified.record.next)
          else if (classified.record.$eve === "stream.lease-ended") leaseEnded = true
          else if (classified.record.$eve === "stream.ended") ended = true
          return
        case "commit":
          index++
          for (const fact of classified.facts) emit(fact)
          return
        case "progress":
          index++
          emit(classified.progress)
          return
        case "invalid":
          index++
          return
        case "unknown":
          return
      }
    }

    try {
      const url = index === 0 ? options.url : `${options.url}?startIndex=${index}`
      const response = await doFetch(url, {
        cache: "no-store",
        headers: options.headers(),
        signal: AbortSignal.any([options.signal, attempt.signal]),
      })
      if (!response.ok) throw new QenexHttpError(response.status, await response.text().catch(() => ""))

      const version = response.headers.get(EVE_STREAM_VERSION_HEADER)
      if (version !== EVE_STREAM_VERSION) {
        throw new Error(
          `The agent's session stream is version ${version ?? "unknown"}; this adapter reads version ${EVE_STREAM_VERSION}`,
        )
      }
      if (!response.body) throw new Error("The agent's session stream response has no body")

      const stream = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>
      reader = stream
      const decoder = new TextDecoder()
      let pending = ""
      for (;;) {
        const { done, value } = await readOnce(
          () => stream.read(),
          idleTimeoutMs,
          () => attempt.abort(),
          options.signal,
        )
        if (done) break
        pending += decoder.decode(value, { stream: true })
        for (let newline = pending.indexOf("\n"); newline !== -1; newline = pending.indexOf("\n")) {
          const line = pending.slice(0, newline).trim()
          pending = pending.slice(newline + 1)
          if (line !== "") apply(line)
          if (ended || leaseEnded) break
        }
        // The agent ended the stream or handed it to another reader: nothing follows.
        if (ended || leaseEnded || options.signal.aborted) break
      }
      if (!ended && !leaseEnded && !options.signal.aborted) {
        // A last line without a line break still belongs to the stream.
        const rest = (pending + decoder.decode()).trim()
        if (rest !== "") apply(rest)
      }
    } catch (error) {
      if (options.signal.aborted) return
      if (!isDisconnect(error)) throw error
      lastError = error
      options.onLog?.(`session stream dropped: ${errorMessage(error)}`)
    } finally {
      attempt.abort()
      if (options.signal.aborted) void reader?.cancel().catch(() => {})
    }

    if (ended || options.signal.aborted) return
    if (leaseEnded && lastError === undefined) {
      // The agent handed the stream to another reader; take it back at once.
      continue
    }
    if (++attempts >= MAX_ATTEMPTS) {
      throw new Error(
        `The agent's session stream kept dropping (${attempts} times)${lastError === undefined ? "" : `: ${errorMessage(lastError)}`}`,
      )
    }
    await sleep(delayMs, options.signal)
    delayMs = Math.min(delayMs * 2, RECONNECT_MAX_MS)
  }
}

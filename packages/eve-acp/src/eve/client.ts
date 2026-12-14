/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 QENEX LTD
 */

/**
 * The QENEX agent's HTTP API: sessions, messages, answers and turn control.
 */

import { readRecord, readString } from "../json.js"
import {
  EVE_SESSION_ID_HEADER,
  EVE_SESSION_ROUTE,
  QenexHttpError,
  sessionCancelRoute,
  sessionEndRoute,
  sessionRoute,
  sessionStreamRoute,
  type EveAnswer,
  type QenexAccepted,
  type QenexDelivery,
} from "./protocol.js"
import type { QenexFetch } from "./stream.js"

/** How long the adapter waits for the agent to confirm that a session ended. */
const END_TIMEOUT_MS = 5_000

export interface QenexClientOptions {
  /** Base URL of the agent, for example `http://127.0.0.1:3001`. */
  readonly baseUrl: string
  /** HTTP Basic credentials. */
  readonly username?: string
  readonly password?: string
  /** Bearer token, sent instead of Basic credentials when set. */
  readonly token?: string
  readonly onLog?: (text: string) => void
  /** The fetch used for every request. Tests substitute one. */
  readonly fetch?: QenexFetch
}

interface RequestOptions {
  readonly body?: Readonly<Record<string, unknown>>
  readonly signal?: AbortSignal
}

export class QenexClient {
  private readonly options: QenexClientOptions
  private readonly baseUrl: string

  constructor(options: QenexClientOptions) {
    this.options = options
    this.baseUrl = options.baseUrl.replace(/\/+$/, "")
  }

  /** The fetch this client was given, for the session stream to use as well. */
  get fetch(): QenexFetch | undefined {
    return this.options.fetch
  }

  /** The headers every request carries. */
  headers(): Headers {
    const headers = new Headers()
    const { token, username, password } = this.options
    if (token) headers.set("authorization", `Bearer ${token}`)
    else if (username !== undefined) {
      headers.set("authorization", `Basic ${Buffer.from(`${username}:${password ?? ""}`, "utf8").toString("base64")}`)
    }
    return headers
  }

  /** The URL of a session's event stream, without a query string. */
  streamUrl(sessionId: string): string {
    return this.url(sessionStreamRoute(sessionId))
  }

  /** Creates an empty session. */
  async createSession(signal?: AbortSignal): Promise<QenexAccepted> {
    return readAccepted(await this.request("POST", EVE_SESSION_ROUTE, { signal }))
  }

  /** Sends a user message. */
  async send(
    sessionId: string,
    message: string,
    inbox: string | undefined,
    signal?: AbortSignal,
  ): Promise<QenexDelivery> {
    const body = inbox === undefined ? { message } : { message, inbox }
    return readDelivery(await this.request("POST", sessionRoute(sessionId), { body, signal }))
  }

  /** Answers interactions the agent opened. */
  async respond(
    sessionId: string,
    answers: readonly EveAnswer[],
    inbox: string | undefined,
    signal?: AbortSignal,
  ): Promise<QenexDelivery> {
    const body = inbox === undefined ? { answers } : { answers, inbox }
    return readDelivery(await this.request("POST", sessionRoute(sessionId), { body, signal }))
  }

  /** Asks the agent to stop a turn. The turn ends with the `cancelled` outcome. */
  async cancel(sessionId: string, turnId: string | undefined, signal?: AbortSignal): Promise<void> {
    await this.request("POST", sessionCancelRoute(sessionId), { body: turnId === undefined ? {} : { turnId }, signal })
  }

  /** Ends a session. */
  async end(sessionId: string): Promise<void> {
    await this.request("POST", sessionEndRoute(sessionId), { body: {}, signal: AbortSignal.timeout(END_TIMEOUT_MS) })
  }

  private url(route: string): string {
    return `${this.baseUrl}${route}`
  }

  private async request(method: string, route: string, options: RequestOptions = {}): Promise<Response> {
    const headers = this.headers()
    const init: RequestInit = { method, headers, cache: "no-store", signal: options.signal }
    if (options.body !== undefined) {
      headers.set("content-type", "application/json")
      init.body = JSON.stringify(options.body)
    }
    const response = await (this.options.fetch ?? ((url, requestInit) => globalThis.fetch(url, requestInit)))(
      this.url(route),
      init,
    )
    if (!response.ok) throw new QenexHttpError(response.status, await response.text().catch(() => ""))
    return response
  }
}

async function readAccepted(response: Response): Promise<QenexAccepted> {
  const json = readRecord(await response.json().catch(() => undefined))
  const sessionId = readString(json?.sessionId) ?? response.headers.get(EVE_SESSION_ID_HEADER)?.trim()
  if (sessionId === undefined || sessionId === "") throw new Error("The agent did not return a session id")
  const deliveryId = readString(json?.deliveryId)
  const inbox = readString(json?.inbox)
  return {
    sessionId,
    ...(deliveryId === undefined || deliveryId === "" ? {} : { deliveryId }),
    ...(inbox === undefined ? {} : { inbox }),
  }
}

async function readDelivery(response: Response): Promise<QenexDelivery> {
  const accepted = await readAccepted(response)
  if (accepted.deliveryId === undefined) throw new Error("The agent did not return a delivery id")
  return accepted as QenexDelivery
}

/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 QENEX LTD
 */

/**
 * The QENEX agent's HTTP protocol: its routes, its session stream and its events.
 *
 * A session is a log of events the agent commits to, plus progress records it streams
 * between commits. The client creates a session, posts messages and answers to it, and
 * reads the log from a newline-delimited stream that follows the session live.
 */

import { isRecord, readArray, readNumber, readRecord, readString, type JsonRecord } from "../json.js"

const EVE_ROUTE_PREFIX = "/eve/v1"
export const EVE_SESSION_ROUTE = `${EVE_ROUTE_PREFIX}/session`

export const EVE_HEALTH_ROUTE = `${EVE_ROUTE_PREFIX}/health`
export const EVE_SESSION_ID_HEADER = "x-eve-session-id"
export const EVE_STREAM_VERSION_HEADER = "x-eve-stream-version"

/** The session stream format this client reads. A stream that announces another version is refused. */
export const EVE_STREAM_VERSION = "27"

export function sessionRoute(sessionId: string): string {
  return `${EVE_SESSION_ROUTE}/${encodeURIComponent(sessionId)}`
}

export function sessionStreamRoute(sessionId: string): string {
  return `${sessionRoute(sessionId)}/stream`
}

export function sessionCancelRoute(sessionId: string): string {
  return `${sessionRoute(sessionId)}/cancel`
}

export function sessionEndRoute(sessionId: string): string {
  return `${sessionRoute(sessionId)}/end`
}

/** One event of the session log: a committed fact or a streamed progress record. */
export interface EveEvent {
  readonly type: string
  readonly data: JsonRecord
  readonly scope?: JsonRecord
}

/** What one line of the session stream carries. */
export type EveStreamLine =
  | {
      readonly kind: "transport"
      readonly record:
        | { readonly $eve: "position"; readonly next: number }
        | { readonly $eve: "heartbeat" | "stream.lease-ended" | "stream.ended" }
    }
  | { readonly kind: "commit"; readonly facts: readonly unknown[] }
  | { readonly kind: "progress"; readonly progress: unknown }
  /** A stored line that is not a record this client understands; it still occupies a position. */
  | { readonly kind: "invalid" }
  /** A transport record of a newer protocol; it is skipped without advancing the position. */
  | { readonly kind: "unknown" }

/** Sorts one parsed stream line. Mirrors the agent's own classification of its stream. */
export function classifyLine(value: unknown): EveStreamLine {
  if (!isRecord(value)) return { kind: "invalid" }
  const transport = readString(value.$eve)
  if (transport !== undefined) {
    if (transport === "position") {
      const next = readNumber(value.next)
      return Number.isSafeInteger(next)
        ? { kind: "transport", record: { $eve: "position", next: next! } }
        : { kind: "unknown" }
    }
    if (transport === "heartbeat" || transport === "stream.lease-ended" || transport === "stream.ended") {
      return { kind: "transport", record: { $eve: transport } }
    }
    return { kind: "unknown" }
  }
  const facts = readArray(value.facts)
  if (facts !== undefined && typeof value.at === "string") return { kind: "commit", facts }
  if (isRecord(value.progress)) return { kind: "progress", progress: value.progress }
  return { kind: "invalid" }
}

/** The event a committed fact or progress record carries, or undefined when it has no type. */
export function toEvent(value: unknown): EveEvent | undefined {
  const record = readRecord(value)
  const type = readString(record?.type)
  if (type === undefined) return undefined
  return { type, data: readRecord(record?.data) ?? {}, scope: readRecord(record?.scope) }
}

/** The receipt for a session or a delivery the agent accepted. */
export interface QenexAccepted {
  readonly sessionId: string
  /** Absent when the agent accepted a session without a delivery. */
  readonly deliveryId?: string
  /** The inbox the next request to this session must name to stay in order. */
  readonly inbox?: string
}

export interface QenexDelivery extends QenexAccepted {
  readonly deliveryId: string
}

/** The user's answer to an interaction the agent opened. */
export interface EveAnswer {
  readonly interactionId: string
  readonly optionId?: string
  readonly text?: string
}

/** Why a delivery ended. A message that starts a turn is `handled`, or `awaiting-input` while paused. */
export type EveDeliveryOutcome = "handled" | "awaiting-input" | "applied" | "ignored" | "refused" | "failed"

/** A request the agent answered with an error status. */
export class QenexHttpError extends Error {
  readonly status: number
  readonly body: string

  constructor(status: number, body: string) {
    super(`QENEX returned HTTP ${status}${describeErrorBody(body)}`)
    this.name = "QenexHttpError"
    this.status = status
    this.body = body
  }
}

const MAX_ERROR_DETAIL = 300

function describeErrorBody(body: string): string {
  const text = body.trim()
  if (text === "") return ""
  let detail = text
  try {
    const json = readRecord(JSON.parse(text))
    detail = readString(json?.error) ?? readString(json?.message) ?? text
  } catch {
    // A body that is not JSON is shown as it is.
  }
  return `: ${detail.length > MAX_ERROR_DETAIL ? `${detail.slice(0, MAX_ERROR_DETAIL)}…` : detail}`
}

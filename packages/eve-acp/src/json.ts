/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 QENEX LTD
 */

/**
 * Reading values out of JSON that another program produced.
 *
 * The QENEX agent sends data this adapter does not control, so every field is read through
 * these helpers instead of being cast.
 */

export type JsonRecord = Readonly<Record<string, unknown>>

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function readRecord(value: unknown): JsonRecord | undefined {
  return isRecord(value) ? value : undefined
}

export function readArray(value: unknown): readonly unknown[] | undefined {
  return Array.isArray(value) ? value : undefined
}

export function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

/** A finite number. JSON has no NaN or infinity, but a peer can still send one. */
export function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

export function readBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** JSON for display: compact, and never longer than `limit` characters. */
export function previewJson(value: unknown, limit = 200): string {
  let text: string
  try {
    text = JSON.stringify(value) ?? String(value)
  } catch {
    text = String(value)
  }
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

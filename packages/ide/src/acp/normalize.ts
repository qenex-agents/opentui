/**
 * Narrows the `unknown` values an ACP agent sends into transcript fields.
 *
 * Every reader is total: a missing or malformed field is left out instead of throwing, so
 * one bad update never takes a turn down.
 */

import { summarizeToolInput, toolKindForName, toolOutputText } from "../agent/summary.js"
import type {
  PermissionOption,
  PermissionOptionKind,
  PlanEntry,
  ToolCallLocation,
  ToolCallStatus,
} from "../agent/transcript.js"
import { readArray, readNumber, readRecord, readString } from "../json.js"
import type { AcpCommand } from "./protocol.js"

const TOOL_CALL_STATUSES: readonly ToolCallStatus[] = ["pending", "in_progress", "completed", "failed"]
const PLAN_STATUSES: readonly PlanEntry["status"][] = ["pending", "in_progress", "completed"]
const PLAN_PRIORITIES: readonly PlanEntry["priority"][] = ["low", "medium", "high"]
const PERMISSION_KINDS: readonly PermissionOptionKind[] = ["allow_once", "allow_always", "reject_once", "reject_always"]

function isOneOf<T extends string>(values: readonly T[], value: string | undefined): value is T {
  return value !== undefined && (values as readonly string[]).includes(value)
}

/** The text one content block contributes to a message. */
export function contentText(value: unknown): string {
  const block = readRecord(value)
  switch (readString(block?.type)) {
    case "text":
      return readString(block?.text) ?? ""
    case "resource":
      // An embedded resource carries its text inline; a binary one has nothing to show.
      return readString(readRecord(block?.resource)?.text) ?? ""
    case "resource_link":
      return `@${readString(block?.name) ?? readString(block?.uri) ?? "resource"}`
    case "image":
      return "[image]"
    case "audio":
      return "[audio]"
    default:
      return ""
  }
}

/** The transcript fields a tool call update carries. A field the update omits is left out. */
export interface AcpToolCallFields {
  title?: string
  toolKind?: string
  status?: ToolCallStatus
  detail?: string
  output?: string
  locations?: readonly ToolCallLocation[]
}

export function toolCallFields(value: unknown): AcpToolCallFields {
  const record = readRecord(value)
  if (!record) return {}
  const fields: AcpToolCallFields = {}

  const title = readString(record.title)
  if (title !== undefined) fields.title = title
  const kind = readString(record.kind)
  const name = readString(record.name)
  if (kind !== undefined) fields.toolKind = kind
  else if (name !== undefined) fields.toolKind = toolKindForName(name)
  const status = readString(record.status)
  if (isOneOf(TOOL_CALL_STATUSES, status)) fields.status = status
  if ("rawInput" in record) fields.detail = summarizeToolInput(record.rawInput)

  // `content` is the agent's rendering of the result and replaces what came before it;
  // `rawOutput` is the tool's own output, shown when there is no rendering.
  const content = readArray(record.content)
  if (content !== undefined)
    fields.output = content
      .map(toolContentText)
      .filter((text) => text !== "")
      .join("\n")
  else if ("rawOutput" in record) fields.output = toolOutputText(record.rawOutput)

  const locations = readArray(record.locations)
  if (locations !== undefined) fields.locations = locations.flatMap(toolCallLocation)
  return fields
}

function toolCallLocation(value: unknown): ToolCallLocation[] {
  const record = readRecord(value)
  const path = readString(record?.path)
  if (path === undefined) return []
  const line = readNumber(record?.line)
  return [line === undefined ? { path } : { path, line }]
}

function toolContentText(value: unknown): string {
  const block = readRecord(value)
  switch (readString(block?.type)) {
    case "content":
      return contentText(block?.content)
    case "diff":
      return formatDiff(
        readString(block?.path) ?? "",
        readString(block?.oldText) ?? "",
        readString(block?.newText) ?? "",
      )
    default:
      // Terminal output needs a terminal the IDE does not offer the agent.
      return ""
  }
}

const DIFF_CONTEXT_LINES = 3

/**
 * A unified diff of the change, trimmed to the lines that differ plus a few lines of
 * context. Lines common to the start and the end are dropped, which is what an edit of a
 * few lines in a large file looks like.
 */
export function formatDiff(path: string, oldText: string, newText: string): string {
  const oldLines = oldText === "" ? [] : oldText.split("\n")
  const newLines = newText === "" ? [] : newText.split("\n")
  let start = 0
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start++
  let oldEnd = oldLines.length
  let newEnd = newLines.length
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--
    newEnd--
  }

  const contextBefore = oldLines.slice(Math.max(0, start - DIFF_CONTEXT_LINES), start)
  const contextAfter = oldLines.slice(oldEnd, oldEnd + DIFF_CONTEXT_LINES)
  return [
    `--- ${path}`,
    `+++ ${path}`,
    ...contextBefore.map((line) => ` ${line}`),
    ...oldLines.slice(start, oldEnd).map((line) => `-${line}`),
    ...newLines.slice(start, newEnd).map((line) => `+${line}`),
    ...contextAfter.map((line) => ` ${line}`),
  ].join("\n")
}

/** The plan entries of a `plan` update; an entry without content is dropped. */
export function planEntries(value: unknown): PlanEntry[] {
  return (readArray(value) ?? []).flatMap((entry) => {
    const record = readRecord(entry)
    const content = readString(record?.content)
    if (content === undefined) return []
    const status = readString(record?.status)
    const priority = readString(record?.priority)
    return [
      {
        content,
        status: isOneOf(PLAN_STATUSES, status) ? status : "pending",
        priority: isOneOf(PLAN_PRIORITIES, priority) ? priority : "medium",
      },
    ]
  })
}

/** The choices of a `session/request_permission` request; an option without an id is dropped. */
export function permissionOptions(value: unknown): PermissionOption[] {
  return (readArray(value) ?? []).flatMap((entry) => {
    const record = readRecord(entry)
    const id = readString(record?.optionId)
    if (id === undefined) return []
    const kind = readString(record?.kind)
    return [{ id, label: readString(record?.name) ?? id, kind: isOneOf(PERMISSION_KINDS, kind) ? kind : "other" }]
  })
}

/** The slash commands of an `available_commands_update`. */
export function readCommands(value: unknown): AcpCommand[] {
  return (readArray(value) ?? []).flatMap((entry) => {
    const record = readRecord(entry)
    const name = readString(record?.name)
    if (name === undefined) return []
    const hint = readString(readRecord(record?.input)?.hint)
    return [
      {
        name,
        description: readString(record?.description) ?? "",
        ...(hint === undefined ? {} : { hint }),
      },
    ]
  })
}

/** The level of a `notice` update; anything but `warning` or `error` is information. */
export function noticeLevel(value: string | undefined): "info" | "warning" | "error" {
  return value === "warning" || value === "error" ? value : "info"
}

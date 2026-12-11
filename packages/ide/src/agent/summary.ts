/**
 * Short descriptions of tool calls, shared by the ACP and QENEX transports so a tool looks
 * the same whichever agent runs it.
 */
import { isRecord, previewJson } from "../json.js"

/** Tested in order, so `web_search` is a search and `read_file` is a read. */
const TOOL_KIND_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/(^|[^a-z])(read|cat|view|open|list|ls|glob)([^a-z]|$)/, "read"],
  [/(edit|write|patch|replace|create|delete|remove|move|rename|insert|apply)/, "edit"],
  [/(bash|shell|exec|run|command|terminal|process|spawn)/, "execute"],
  [/(search|grep|find|lookup|query)/, "search"],
  [/(fetch|http|web|browse|download|url|curl)/, "fetch"],
  [/(think|reason|plan|consider)/, "think"],
]

/** The transcript's tool kind for a tool name: `read`, `edit`, `execute`, `search`, `fetch`, `think` or `other`. */
export function toolKindForName(name: string): string {
  const lower = name.toLowerCase()
  for (const [pattern, kind] of TOOL_KIND_PATTERNS) {
    if (pattern.test(lower)) return kind
  }
  return "other"
}

/** Input fields that say what a tool does on their own, in the order they are preferred. */
const INPUT_FIELDS = ["command", "cmd", "path", "file_path", "filePath", "filename", "file", "pattern", "query", "url"]

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/** One line describing what a tool was asked to do: its command, path, query or URL. */
export function summarizeToolInput(input: unknown, limit = 200): string {
  if (typeof input === "string") return clip(input, limit)
  if (input === undefined || input === null) return ""
  if (!isRecord(input)) return previewJson(input, limit)
  for (const field of INPUT_FIELDS) {
    const value = input[field]
    if (typeof value === "string" && value !== "") return clip(value, limit)
    if (Array.isArray(value) && value.every((part) => typeof part === "string")) return clip(value.join(" "), limit)
  }
  return previewJson(input, limit)
}

/** Tool output as text: a string as it is, anything else as compact JSON. */
export function toolOutputText(value: unknown, limit = 4000): string {
  if (typeof value === "string") return clip(value, limit)
  if (value === undefined || value === null) return ""
  return previewJson(value, limit)
}

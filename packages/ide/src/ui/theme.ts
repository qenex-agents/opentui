import type { ThemeTokenStyle } from "@opentui/core"

export const theme = {
  background: "#0d1117",
  panel: "#161b22",
  panelAlt: "#1c2128",
  border: "#30363d",
  borderFocus: "#58a6ff",
  text: "#c9d1d9",
  muted: "#8b949e",
  faint: "#6e7681",
  accent: "#58a6ff",
  success: "#3fb950",
  warning: "#d29922",
  error: "#f85149",
  info: "#79c0ff",
  selection: "#264f78",
  gutter: "#6e7681",
  gutterBackground: "#0d1117",
  overlay: "#1f242c",
} as const

const style = (
  scope: string[],
  foreground: string,
  extra: Partial<ThemeTokenStyle["style"]> = {},
): ThemeTokenStyle => ({
  scope,
  style: { foreground, ...extra },
})

/** Syntax colours. Scopes follow the tree-sitter highlight groups the bundled parsers emit. */
export const syntaxTheme: ThemeTokenStyle[] = [
  style(["default"], theme.text),
  style(["keyword", "keyword.control", "keyword.function", "keyword.operator", "storage", "storage.type"], "#ff7b72"),
  style(["string", "string.quoted", "string.template", "string.special"], "#a5d6ff"),
  style(["comment", "comment.line", "comment.block"], "#8b949e", { italic: true }),
  style(["number", "number.float", "constant", "constant.builtin", "constant.numeric"], "#79c0ff"),
  style(["function", "function.call", "function.method", "function.definition", "method"], "#d2a8ff"),
  style(["type", "type.builtin", "constructor", "class"], "#ffa657"),
  style(["variable", "variable.parameter", "parameter", "property", "field"], "#c9d1d9"),
  style(["variable.builtin", "variable.member", "property.builtin"], "#79c0ff"),
  style(["operator", "punctuation", "punctuation.bracket", "punctuation.delimiter"], "#c9d1d9"),
  style(["tag", "tag.builtin"], "#7ee787"),
  style(["attribute", "label"], "#79c0ff"),
  style(["escape", "string.escape", "character.special"], "#79c0ff"),
  style(["markup.heading", "markup.heading.1", "markup.heading.2", "markup.heading.3"], "#79c0ff", { bold: true }),
  style(["markup.strong", "markup.bold"], theme.text, { bold: true }),
  style(["markup.italic", "markup.emphasis"], theme.text, { italic: true }),
  style(["markup.link", "markup.link.url", "markup.url"], "#58a6ff", { underline: true }),
  style(["markup.raw", "markup.raw.block", "markup.raw.inline"], "#a5d6ff"),
  style(["markup.list", "markup.quote"], "#8b949e"),
  style(["markup.strikethrough"], theme.muted, { strikethrough: true }),
]

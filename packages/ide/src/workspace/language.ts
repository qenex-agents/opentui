import { basename, extname } from "node:path"

export interface LanguageInfo {
  /** The language identifier sent to language servers. */
  readonly id: string
  /** The tree-sitter filetype, or null when no bundled parser highlights this language. */
  readonly filetype: string | null
}

const plain = (id: string): LanguageInfo => ({ id, filetype: null })

const TYPESCRIPT: LanguageInfo = { id: "typescript", filetype: "typescript" }
const TYPESCRIPT_REACT: LanguageInfo = { id: "typescriptreact", filetype: "typescriptreact" }
const JAVASCRIPT: LanguageInfo = { id: "javascript", filetype: "javascript" }
const JAVASCRIPT_REACT: LanguageInfo = { id: "javascriptreact", filetype: "javascriptreact" }
const MARKDOWN: LanguageInfo = { id: "markdown", filetype: "markdown" }
const ZIG: LanguageInfo = { id: "zig", filetype: "zig" }

const BY_EXTENSION: Readonly<Record<string, LanguageInfo>> = {
  ".ts": TYPESCRIPT,
  ".mts": TYPESCRIPT,
  ".cts": TYPESCRIPT,
  ".tsx": TYPESCRIPT_REACT,
  ".js": JAVASCRIPT,
  ".mjs": JAVASCRIPT,
  ".cjs": JAVASCRIPT,
  ".jsx": JAVASCRIPT_REACT,
  ".md": MARKDOWN,
  ".markdown": MARKDOWN,
  ".zig": ZIG,
  ".json": plain("json"),
  ".jsonc": plain("jsonc"),
  ".py": plain("python"),
  ".pyi": plain("python"),
  ".go": plain("go"),
  ".rs": plain("rust"),
  ".c": plain("c"),
  ".h": plain("c"),
  ".cc": plain("cpp"),
  ".cpp": plain("cpp"),
  ".cxx": plain("cpp"),
  ".hpp": plain("cpp"),
  ".hh": plain("cpp"),
  ".m": plain("objective-c"),
  ".mm": plain("objective-cpp"),
  ".java": plain("java"),
  ".kt": plain("kotlin"),
  ".kts": plain("kotlin"),
  ".swift": plain("swift"),
  ".rb": plain("ruby"),
  ".php": plain("php"),
  ".lua": plain("lua"),
  ".sh": plain("shellscript"),
  ".bash": plain("shellscript"),
  ".zsh": plain("shellscript"),
  ".yaml": plain("yaml"),
  ".yml": plain("yaml"),
  ".toml": plain("toml"),
  ".html": plain("html"),
  ".htm": plain("html"),
  ".css": plain("css"),
  ".scss": plain("scss"),
  ".less": plain("less"),
  ".tf": plain("terraform"),
  ".tfvars": plain("terraform"),
  ".sql": plain("sql"),
  ".xml": plain("xml"),
  ".cs": plain("csharp"),
  ".ex": plain("elixir"),
  ".exs": plain("elixir"),
  ".dart": plain("dart"),
}

const BY_FILENAME: Readonly<Record<string, LanguageInfo>> = {
  dockerfile: plain("dockerfile"),
  makefile: plain("makefile"),
  "cmakelists.txt": plain("cmake"),
  "go.mod": plain("go.mod"),
  ".gitignore": plain("ignore"),
}

export const PLAIN_TEXT: LanguageInfo = plain("plaintext")

/** Identifies the language of a path by file name, then by extension. */
export function languageForPath(path: string): LanguageInfo {
  const name = basename(path).toLowerCase()
  const byName = BY_FILENAME[name]
  if (byName) return byName
  return BY_EXTENSION[extname(name)] ?? PLAIN_TEXT
}

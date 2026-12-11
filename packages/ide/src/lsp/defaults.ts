import type { LspServerConfig } from "../config.js"

/**
 * The servers the IDE knows how to start. Each command must be on `PATH`; a server that
 * is not installed is skipped with an error when a file of its language is first opened.
 *
 * A config entry is merged over the built-in server with the same id, and config entries
 * are considered first, so a configured server wins for a language both of them handle.
 */
export const DEFAULT_LSP_SERVERS: Readonly<Record<string, LspServerConfig>> = {
  typescript: {
    command: "typescript-language-server",
    args: ["--stdio"],
    languages: ["typescript", "typescriptreact", "javascript", "javascriptreact"],
  },
  python: { command: "pyright-langserver", args: ["--stdio"], languages: ["python"] },
  go: { command: "gopls", languages: ["go", "go.mod"] },
  rust: { command: "rust-analyzer", languages: ["rust"] },
  "c-cpp": { command: "clangd", languages: ["c", "cpp", "objective-c", "objective-cpp"] },
  json: { command: "vscode-json-language-server", args: ["--stdio"], languages: ["json", "jsonc"] },
  yaml: { command: "yaml-language-server", args: ["--stdio"], languages: ["yaml"] },
  toml: { command: "taplo", args: ["lsp", "stdio"], languages: ["toml"] },
  html: { command: "vscode-html-language-server", args: ["--stdio"], languages: ["html"] },
  css: { command: "vscode-css-language-server", args: ["--stdio"], languages: ["css", "scss", "less"] },
  shellscript: { command: "bash-language-server", args: ["start"], languages: ["shellscript"] },
  markdown: { command: "marksman", args: ["server"], languages: ["markdown"] },
  zig: { command: "zls", languages: ["zig"] },
  php: { command: "intelephense", args: ["--stdio"], languages: ["php"] },
  ruby: { command: "solargraph", args: ["stdio"], languages: ["ruby"] },
  terraform: { command: "terraform-ls", args: ["serve"], languages: ["terraform"] },
  csharp: { command: "OmniSharp", args: ["-lsp"], languages: ["csharp"] },
  kotlin: { command: "kotlin-language-server", languages: ["kotlin"] },
  swift: { command: "sourcekit-lsp", languages: ["swift"] },
}

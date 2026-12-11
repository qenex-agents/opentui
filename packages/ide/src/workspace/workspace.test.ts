import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { DocumentError, DocumentStore, MAX_DOCUMENT_BYTES } from "./documents.js"
import { FileTree } from "./file-tree.js"
import { PLAIN_TEXT, languageForPath } from "./language.js"
import { canonicalPath, isAbsolutePath, normalizeUri, pathToUri, uriToPath } from "./uri.js"

const IS_WINDOWS = process.platform === "win32"
const temporaryDirs: string[] = []

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "qenex-ide-workspace-"))
  temporaryDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("uri", () => {
  test("round-trips absolute paths", () => {
    const paths = IS_WINDOWS
      ? ["C:\\Users\\dev\\my project\\файл.ts", "C:\\x", "\\\\server\\share\\dir\\file.txt"]
      : ["/home/dev/my project/файл.ts", "/x", "/tmp/a b/c#d?e%f.ts"]
    for (const path of paths) expect(uriToPath(pathToUri(path))).toBe(path)
  })

  test("encodes reserved characters exactly once", () => {
    const uri = pathToUri(IS_WINDOWS ? "C:\\a b\\c#d.ts" : "/a b/c#d.ts")
    expect(uri).toBe(IS_WINDOWS ? "file:///C:/a%20b/c%23d.ts" : "file:///a%20b/c%23d.ts")
    expect(uriToPath(uri)).toBe(IS_WINDOWS ? "C:\\a b\\c#d.ts" : "/a b/c#d.ts")
  })

  test("resolves a relative path against the working directory", () => {
    expect(uriToPath(pathToUri("file.ts"))).toBe(resolve("file.ts"))
  })

  test("gives a file one URI however the URI is spelled", () => {
    const uri = pathToUri(IS_WINDOWS ? "C:\\Users\\dev\\файл.ts" : "/home/dev/файл.ts")
    // What a vscode-languageserver-based server answers with: another encoding, and on
    // Windows a lower-case drive letter with an encoded colon.
    const spelled = IS_WINDOWS ? "file:///c%3A/Users/dev/файл.ts" : "file:///home/dev/файл.ts"
    expect(normalizeUri(spelled)).toBe(uri)
    expect(normalizeUri(uri)).toBe(uri)
  })

  test("leaves a URI that is not a file alone", () => {
    expect(normalizeUri("untitled:Untitled-1")).toBe("untitled:Untitled-1")
    expect(normalizeUri("not a uri")).toBe("not a uri")
  })

  test.skipIf(!IS_WINDOWS)("upper-cases the drive letter of a Windows path", () => {
    expect(canonicalPath("c:\\project\\main.ts")).toBe("C:\\project\\main.ts")
    expect(canonicalPath("C:\\project\\main.ts")).toBe("C:\\project\\main.ts")
    expect(canonicalPath("\\\\server\\share\\x")).toBe("\\\\server\\share\\x")
    expect(uriToPath("file:///c%3A/project/main.ts")).toBe("C:\\project\\main.ts")
    expect(pathToUri("c:\\project\\main.ts")).toBe("file:///C:/project/main.ts")
  })

  test("rejects anything that is not a file URI", () => {
    expect(() => uriToPath("https://example.com/x")).toThrow()
    expect(() => uriToPath("not a uri")).toThrow()
  })

  test("recognizes absolute paths", () => {
    expect(isAbsolutePath(resolve("x"))).toBe(true)
    expect(isAbsolutePath("relative/x")).toBe(false)
  })
})

describe("languageForPath", () => {
  test("maps extensions to language ids and bundled filetypes", () => {
    expect(languageForPath("src/app.ts")).toEqual({ id: "typescript", filetype: "typescript" })
    expect(languageForPath("src/app.tsx")).toEqual({ id: "typescriptreact", filetype: "typescriptreact" })
    expect(languageForPath("src/app.jsx")).toEqual({ id: "javascriptreact", filetype: "javascriptreact" })
    expect(languageForPath("README.md")).toEqual({ id: "markdown", filetype: "markdown" })
    expect(languageForPath("build.zig")).toEqual({ id: "zig", filetype: "zig" })
    expect(languageForPath("main.py")).toEqual({ id: "python", filetype: null })
  })

  test("maps names without an extension and falls back to plain text", () => {
    expect(languageForPath("/repo/Dockerfile").id).toBe("dockerfile")
    expect(languageForPath("/repo/Makefile").id).toBe("makefile")
    expect(languageForPath("notes.unknown")).toBe(PLAIN_TEXT)
    expect(languageForPath("LICENSE")).toBe(PLAIN_TEXT)
  })
})

describe("FileTree", () => {
  function fixture(): string {
    const root = workspace()
    mkdirSync(join(root, "src", "nested"), { recursive: true })
    mkdirSync(join(root, "node_modules", "pkg"), { recursive: true })
    writeFileSync(join(root, "README.md"), "")
    writeFileSync(join(root, "src", "a.ts"), "")
    writeFileSync(join(root, "src", "nested", "b.ts"), "")
    writeFileSync(join(root, "node_modules", "pkg", "index.js"), "")
    return root
  }

  test("lists the top level with directories first and ignores node_modules", () => {
    const tree = new FileTree({ root: fixture() })
    expect(tree.rows().map((row) => row.name)).toEqual(["src", "README.md"])
    expect(tree.files()).toEqual([join(tree.root, "README.md")])
  })

  test("reads a directory only when it is expanded", () => {
    const tree = new FileTree({ root: fixture() })
    expect(tree.toggle(join(tree.root, "src"))).toBe(true)
    expect(tree.rows().map((row) => row.name)).toEqual(["src", "nested", "a.ts", "README.md"])
    expect(tree.rows()[1]!.depth).toBe(1)

    tree.expand(join(tree.root, "src", "nested"))
    expect(tree.files().map((path) => tree.relative(path))).toEqual(["src/nested/b.ts", "src/a.ts", "README.md"])
  })

  test("collapsing a directory hides its expanded descendants", () => {
    const tree = new FileTree({ root: fixture() })
    const src = join(tree.root, "src")
    tree.expand(src)
    tree.expand(join(src, "nested"))
    tree.collapse(src)
    expect(tree.rows().map((row) => row.name)).toEqual(["src", "README.md"])
    expect(tree.isExpanded(join(src, "nested"))).toBe(false)
  })

  test("reports a directory that cannot be expanded", () => {
    const tree = new FileTree({ root: fixture() })
    expect(tree.expand(join(tree.root, "missing"))).toBe(false)
    expect(tree.expand(join(tree.root, "README.md"))).toBe(false)
  })

  test("refresh keeps the expansion state and picks up new files", () => {
    const root = fixture()
    const tree = new FileTree({ root })
    tree.expand(join(root, "src"))
    expect(tree.files().map((path) => tree.relative(path))).toEqual(["src/a.ts", "README.md"])

    writeFileSync(join(root, "src", "c.ts"), "")
    rmSync(join(root, "README.md"))
    tree.refresh()
    expect(tree.isExpanded(join(root, "src"))).toBe(true)
    expect(tree.files().map((path) => tree.relative(path))).toEqual(["src/a.ts", "src/c.ts"])
  })

  test("truncates a directory with more entries than the limit", () => {
    const root = workspace()
    for (let index = 0; index < 5; index++) writeFileSync(join(root, `file-${index}.ts`), "")
    const tree = new FileTree({ root, maxEntriesPerDirectory: 3 })
    const rows = tree.rows()
    expect(rows).toHaveLength(3)
    expect(rows[0]!.truncated).toBe(true)
  })
})

describe("DocumentStore", () => {
  test("opens a file and reports its language", () => {
    const root = workspace()
    writeFileSync(join(root, "main.ts"), "const a = 1\n")
    const store = new DocumentStore()
    const document = store.open(join(root, "main.ts"))

    expect(document.text).toBe("const a = 1\n")
    expect(document.language.id).toBe("typescript")
    expect(document.dirty).toBe(false)
    expect(document.version).toBe(1)
    expect(store.open(join(root, "main.ts"))).toBe(document)
  })

  test("normalizes CRLF on open and writes it back on save", async () => {
    const root = workspace()
    const path = join(root, "crlf.txt")
    writeFileSync(path, "one\r\ntwo\r\n")
    const store = new DocumentStore()
    const document = store.open(path)

    expect(document.text).toBe("one\ntwo\n")
    expect(document.eol).toBe("\r\n")
    store.update(path, "one\ntwo\nthree\n")
    store.save(path)
    expect(await Bun.file(path).text()).toBe("one\r\ntwo\r\nthree\r\n")
    expect(document.dirty).toBe(false)
  })

  test("tracks versions and the dirty flag, and emits events", () => {
    const root = workspace()
    writeFileSync(join(root, "a.txt"), "a")
    const store = new DocumentStore()
    const events: string[] = []
    store.onChange((event) => events.push(`${event.type}:${event.document.version}`))

    const document = store.open(join(root, "a.txt"))
    store.update(document.path, "a")
    store.update(document.path, "ab")
    store.applyEdits(document.path, [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: "A" },
    ])
    store.save(document.path)
    store.close(document.path)

    expect(events).toEqual(["opened:1", "changed:2", "changed:3", "saved:3", "closed:3"])
    expect(document.text).toBe("Ab")
    expect(store.list()).toEqual([])
  })

  test("refuses a missing file, a file that is not open and an oversized file", () => {
    const root = workspace()
    const store = new DocumentStore()
    expect(() => store.open(join(root, "missing.ts"))).toThrow(DocumentError)
    expect(() => store.update(join(root, "missing.ts"), "x")).toThrow(DocumentError)

    const big = join(root, "big.bin")
    writeFileSync(big, new Uint8Array(MAX_DOCUMENT_BYTES + 1))
    expect(() => store.open(big)).toThrow(DocumentError)
  })
})

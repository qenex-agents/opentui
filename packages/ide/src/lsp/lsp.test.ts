import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { TestPeer, failureOf, settle, spawnPeer } from "../testing/peer.js"
import { normalizeUri, pathToUri } from "../workspace/uri.js"
import { LspManager, type LspManagerOptions } from "./manager.js"
import type { LspServerStatus, LspWorkspaceEdit } from "./protocol.js"

const CAPABILITIES = {
  textDocumentSync: { openClose: true, change: 1, save: { includeText: true } },
  completionProvider: {},
  hoverProvider: true,
  definitionProvider: true,
  referencesProvider: true,
  documentSymbolProvider: true,
  workspaceSymbolProvider: true,
  documentFormattingProvider: true,
  renameProvider: true,
  codeActionProvider: true,
}

const RANGE = { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }
/** The canonical spelling of the document the tests open, which is what the IDE uses on this platform. */
const URI = normalizeUri("file:///workspace/main.testlang")
const DOCUMENT = { uri: URI, languageId: "testlang", version: 1, text: "const a = 1" }
const POSITION = { line: 0, character: 6 }

const workspaces: string[] = []

afterEach(() => {
  for (const dir of workspaces.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function workspace(markers: readonly string[] = []): string {
  const root = mkdtempSync(join(tmpdir(), "qenex-ide-lsp-"))
  workspaces.push(root)
  for (const marker of markers) writeFileSync(join(root, marker), "")
  return root
}

interface SetupOptions {
  readonly root?: string
  readonly rootMarkers?: readonly string[]
  readonly settings?: unknown
  readonly applyEdit?: (edit: LspWorkspaceEdit) => Promise<boolean>
  readonly onStartError?: (server: LspServerStatus) => void
  /** Answers `initialize` with these capabilities instead of the full set. */
  readonly capabilities?: unknown
  /** Leaves `initialize` unanswered, so the test decides when the server is up. */
  readonly manualStart?: boolean
}

/** A manager for one test server, with the peer answering `initialize`, `shutdown` and `exit`. */
function setup(options: SetupOptions = {}) {
  const peer = new TestPeer("content-length")
  const root = options.root ?? workspace()
  const manager = new LspManager({
    workspaceRoot: root,
    servers: {
      test: {
        command: "test-ls",
        args: ["--stdio"],
        languages: ["testlang"],
        rootMarkers: options.rootMarkers,
        settings: options.settings,
      },
    },
    spawn: spawnPeer(peer),
    applyEdit: options.applyEdit,
    onStartError: options.onStartError,
  } satisfies LspManagerOptions)
  peer.onMessage = (message) => {
    if (message.id === undefined || message.id === null) {
      if (message.method === "exit") peer.exit()
      return
    }
    if (message.method === "initialize" && !options.manualStart) {
      peer.respond(message.id, { capabilities: options.capabilities ?? CAPABILITIES })
    } else if (message.method === "shutdown") {
      peer.respond(message.id, null)
    }
  }
  return { peer, manager, root }
}

/** Starts the manager's server and waits for it to be running. */
async function started(options: SetupOptions = {}) {
  const context = setup(options)
  context.manager.openDocument(DOCUMENT)
  await settle()
  return context
}

describe("LspManager document sync", () => {
  test("starts the server for a language and syncs the document", async () => {
    const { peer, manager, root } = await started()

    expect(peer.request("initialize").params).toMatchObject({
      rootUri: pathToUri(root),
      workspaceFolders: [{ uri: pathToUri(root) }],
      clientInfo: { name: "qenex-ide" },
      capabilities: { textDocument: { hover: { contentFormat: ["markdown", "plaintext"] } } },
    })
    expect(peer.notifications("initialized")).toHaveLength(1)
    expect(peer.notifications("textDocument/didOpen")[0]?.params).toEqual({
      textDocument: { uri: URI, languageId: "testlang", version: 1, text: "const a = 1" },
    })
    expect(manager.statuses.get("test")?.state).toBe("running")

    manager.changeDocument(URI, 2, "const a = 2")
    expect(peer.notifications("textDocument/didChange")[0]?.params).toEqual({
      textDocument: { uri: URI, version: 2 },
      contentChanges: [{ text: "const a = 2" }],
    })

    manager.saveDocument(URI, "const a = 2")
    expect(peer.notifications("textDocument/didSave")[0]?.params).toEqual({
      textDocument: { uri: URI },
      text: "const a = 2",
    })

    manager.closeDocument(URI)
    expect(peer.notifications("textDocument/didClose")).toHaveLength(1)
    await manager.dispose()
  })

  test("queues a document opened while the server is starting", async () => {
    const { peer, manager } = setup({ manualStart: true })
    manager.openDocument(DOCUMENT)
    manager.changeDocument(URI, 2, "const a = 2")
    await settle()

    expect(peer.notifications("textDocument/didOpen")).toHaveLength(0)
    expect(manager.statuses.get("test")?.state).toBe("starting")

    peer.respond(peer.request("initialize").id!, { capabilities: CAPABILITIES })
    await settle()

    // The queued document opens with the version and text it has now, not the ones it had.
    expect(peer.notifications("textDocument/didOpen")[0]?.params).toEqual({
      textDocument: { uri: URI, languageId: "testlang", version: 2, text: "const a = 2" },
    })
    await manager.dispose()
  })

  test("does not start a server whose root marker is missing", async () => {
    const { peer, manager } = setup({ rootMarkers: ["testlang.config.json"] })
    manager.openDocument(DOCUMENT)
    await settle()

    expect(peer.sent).toHaveLength(0)
    expect(manager.statuses.size).toBe(0)
    expect(await manager.completion(URI, POSITION)).toEqual([])
    expect(await manager.hover(URI, POSITION)).toBeNull()
    await manager.dispose()
  })

  test("starts a server whose root marker exists", async () => {
    const { peer, manager } = await started({
      root: workspace(["testlang.config.json"]),
      rootMarkers: ["testlang.config.json"],
    })
    expect(peer.requests("initialize")).toHaveLength(1)
    await manager.dispose()
  })
})

describe("LspManager language features", () => {
  test("answers from the server that owns the document", async () => {
    const { peer, manager } = await started()
    peer.onMessage = (message) => {
      const id = message.id!
      switch (message.method) {
        case "textDocument/completion":
          peer.respond(id, {
            isIncomplete: false,
            items: [
              {
                label: "alpha",
                detail: "const alpha: number",
                insertText: "alpha",
                textEdit: { range: RANGE, newText: "alpha" },
                additionalTextEdits: [{ range: RANGE, newText: "import alpha" }],
              },
              { label: 7 },
            ],
          })
          return
        case "textDocument/hover":
          peer.respond(id, { contents: [{ language: "testlang", value: "const a: number" }, "A number."] })
          return
        case "textDocument/definition":
          peer.respond(id, { targetUri: URI, targetSelectionRange: RANGE })
          return
        case "textDocument/references":
          peer.respond(id, [{ uri: URI, range: RANGE }])
          return
        case "textDocument/documentSymbol":
          peer.respond(id, [
            { name: "a", kind: 13, range: RANGE, selectionRange: RANGE, children: [] },
            { name: "b", kind: 12, location: { uri: URI, range: RANGE } },
          ])
          return
        case "workspace/symbol":
          peer.respond(id, [{ name: "a", kind: 13, containerName: "main", location: { uri: URI } }])
          return
        case "textDocument/formatting":
          peer.respond(id, [{ range: RANGE, newText: "const a = 1;" }])
          return
        case "textDocument/rename":
          peer.respond(id, {
            changes: { [URI]: [{ range: RANGE, newText: "b" }] },
            documentChanges: [{ textDocument: { uri: URI, version: 2 }, edits: [{ range: RANGE, newText: "b" }] }],
          })
          return
        case "textDocument/codeAction":
          peer.respond(id, [
            { title: "Fix it", kind: "quickfix", edit: { changes: { [URI]: [{ range: RANGE, newText: "b" }] } } },
            { title: "Run a command", kind: "refactor", command: { command: "do.it", title: "Do it" } },
          ])
          return
        default:
          peer.fail(id, -32601, `Unexpected method ${message.method}`)
      }
    }

    expect(await manager.completion(URI, POSITION)).toEqual([
      {
        label: "alpha",
        detail: "const alpha: number",
        insertText: "alpha",
        textEdit: { range: RANGE, newText: "alpha" },
        additionalTextEdits: [{ range: RANGE, newText: "import alpha" }],
      },
    ])
    expect(await manager.hover(URI, POSITION)).toEqual({ contents: "const a: number\n\nA number." })
    expect(await manager.definition(URI, POSITION)).toEqual([{ uri: URI, range: RANGE }])
    expect(await manager.references(URI, POSITION, true)).toEqual([{ uri: URI, range: RANGE }])
    expect(peer.request("textDocument/references").params).toMatchObject({ context: { includeDeclaration: true } })
    expect(await manager.documentSymbols(URI)).toEqual([
      { name: "a", detail: undefined, kind: 13, range: RANGE, selectionRange: RANGE, children: [] },
      { name: "b", detail: undefined, kind: 12, range: RANGE, selectionRange: RANGE, children: [] },
    ])
    // A `WorkspaceSymbol` names only a URI, so it is reported at the start of its file.
    expect(await manager.workspaceSymbols("a")).toEqual([
      {
        name: "a",
        kind: 13,
        containerName: "main",
        location: { uri: URI, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } },
      },
    ])
    expect(await manager.formatting(URI)).toEqual([{ range: RANGE, newText: "const a = 1;" }])
    expect(await manager.rename(URI, POSITION, "b")).toEqual({ [URI]: [{ range: RANGE, newText: "b" }] })
    expect(await manager.codeActions(URI, RANGE, [])).toEqual([
      { title: "Fix it", kind: "quickfix", edit: { [URI]: [{ range: RANGE, newText: "b" }] } },
    ])
    await manager.dispose()
  })

  test("does not ask for a feature the server does not have", async () => {
    const { peer, manager } = await started({ capabilities: { textDocumentSync: 1 } })

    expect(await manager.completion(URI, POSITION)).toEqual([])
    expect(await manager.definition(URI, POSITION)).toEqual([])
    expect(await manager.documentSymbols(URI)).toEqual([])
    expect(await manager.workspaceSymbols("a")).toEqual([])
    expect(await manager.formatting(URI)).toEqual([])
    expect(await manager.rename(URI, POSITION, "b")).toBeNull()
    expect(await manager.codeActions(URI, RANGE, [])).toEqual([])
    expect(await manager.hover(URI, POSITION)).toBeNull()
    expect(peer.requests("textDocument/completion")).toHaveLength(0)
    expect(peer.requests("textDocument/hover")).toHaveLength(0)
    expect(peer.requests("workspace/symbol")).toHaveLength(0)
    await manager.dispose()
  })

  test("has no answer for a document that is not open", async () => {
    const { peer, manager } = await started()
    expect(await manager.completion("file:///workspace/other.testlang", POSITION)).toEqual([])
    expect(peer.requests("textDocument/completion")).toHaveLength(0)
    await manager.dispose()
  })
})

describe("LspManager diagnostics", () => {
  test("publishes what the server reports and clears it with an empty list", async () => {
    const { peer, manager } = await started()
    const seen: { uri: string; messages: string[] }[] = []
    manager.onDiagnostics((uri, diagnostics) => seen.push({ uri, messages: diagnostics.map((entry) => entry.message) }))

    const diagnostic = { range: RANGE, severity: 1, code: "E1", source: "test", message: "Bad thing" }
    peer.send({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: { uri: URI, diagnostics: [diagnostic, { range: RANGE }, { range: RANGE, message: "Hint", severity: 4 }] },
    })
    await settle()

    expect(manager.getDiagnostics(URI)).toEqual([
      { range: RANGE, severity: 1, code: "E1", source: "test", message: "Bad thing" },
      { range: RANGE, severity: 4, code: undefined, source: undefined, message: "Hint" },
    ])
    expect(seen).toEqual([{ uri: URI, messages: ["Bad thing", "Hint"] }])

    peer.send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: URI, diagnostics: [] } })
    await settle()
    expect(manager.getDiagnostics(URI)).toEqual([])
    expect(seen).toEqual([
      { uri: URI, messages: ["Bad thing", "Hint"] },
      { uri: URI, messages: [] },
    ])
    await manager.dispose()
  })
})

describe("LspManager server requests", () => {
  test("applies an edit the server asks for", async () => {
    const edits: LspWorkspaceEdit[] = []
    const { peer, manager } = await started({ applyEdit: async (edit) => (edits.push(edit), true) })

    peer.send({
      jsonrpc: "2.0",
      id: 7,
      method: "workspace/applyEdit",
      params: { label: "Rename", edit: { changes: { [URI]: [{ range: RANGE, newText: "b" }] } } },
    })
    await settle()

    expect(edits).toEqual([{ [URI]: [{ range: RANGE, newText: "b" }] }])
    expect(peer.sent.at(-1)).toEqual({ jsonrpc: "2.0", id: 7, result: { applied: true } })
    await manager.dispose()
  })

  test("tells the server when an edit could not be applied", async () => {
    const { peer, manager } = await started({ applyEdit: async () => false })
    peer.send({
      jsonrpc: "2.0",
      id: 8,
      method: "workspace/applyEdit",
      params: { edit: { changes: { [URI]: [{ range: RANGE, newText: "b" }] } } },
    })
    await settle()

    expect(peer.sent.at(-1)).toMatchObject({ id: 8, result: { applied: false } })
    await manager.dispose()
  })

  test("answers workspace/configuration from the configured settings", async () => {
    const { peer, manager } = await started({ settings: { testlang: { format: { semicolons: true } } } })
    peer.send({
      jsonrpc: "2.0",
      id: 9,
      method: "workspace/configuration",
      params: { items: [{ section: "testlang.format" }, { section: "testlang.missing" }, { section: "other" }] },
    })
    await settle()

    expect(peer.sent.at(-1)).toEqual({
      jsonrpc: "2.0",
      id: 9,
      result: [{ semicolons: true }, null, null],
    })
    await manager.dispose()
  })

  test("refuses a method it does not implement", async () => {
    const { peer, manager } = await started()
    peer.send({ jsonrpc: "2.0", id: 10, method: "window/showMessageRequest", params: { message: "Hi" } })
    await settle()
    expect(peer.sent.at(-1)).toEqual({ jsonrpc: "2.0", id: 10, result: null })

    peer.send({ jsonrpc: "2.0", id: 11, method: "terminal/create", params: {} })
    await settle()
    expect(peer.sent.at(-1)).toMatchObject({ id: 11, error: { code: -32601 } })
    await manager.dispose()
  })
})

describe("LspManager URI spelling", () => {
  test("matches a document the server spells differently", async () => {
    const edits: LspWorkspaceEdit[] = []
    const { peer, manager } = setup({ applyEdit: async (edit) => (edits.push(edit), true) })
    const uri = pathToUri("/workspace/café.testlang")
    const spelled = "file:///workspace/café.testlang"
    manager.openDocument({ uri, languageId: "testlang", version: 1, text: "const a = 1" })
    await settle()

    peer.onMessage = (message) => {
      const id = message.id!
      if (message.method === "textDocument/definition") peer.respond(id, { uri: spelled, range: RANGE })
      else if (message.method === "textDocument/rename")
        peer.respond(id, { changes: { [spelled]: [{ range: RANGE, newText: "b" }] } })
      else if (message.method === "workspace/symbol")
        peer.respond(id, [{ name: "a", kind: 13, location: { uri: spelled } }])
    }
    peer.send({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: { uri: spelled, diagnostics: [{ range: RANGE, message: "Bad thing" }] },
    })
    peer.send({
      jsonrpc: "2.0",
      id: 40,
      method: "workspace/applyEdit",
      params: { edit: { changes: { [spelled]: [{ range: RANGE, newText: "c" }] } } },
    })
    await settle()

    // Every answer is reported under the URI the IDE opened the document with.
    expect(uri).not.toBe(spelled)
    expect(manager.getDiagnostics(uri).map((diagnostic) => diagnostic.message)).toEqual(["Bad thing"])
    expect(await manager.definition(uri, POSITION)).toEqual([{ uri, range: RANGE }])
    expect(await manager.rename(uri, POSITION, "b")).toEqual({ [uri]: [{ range: RANGE, newText: "b" }] })
    expect((await manager.workspaceSymbols("a"))[0]?.location.uri).toBe(uri)
    expect(edits).toEqual([{ [uri]: [{ range: RANGE, newText: "c" }] }])
    await manager.dispose()
  })
})

describe("LspManager lifecycle", () => {
  test("shuts the server down and waits for it to exit", async () => {
    const { peer, manager } = await started()
    await manager.dispose()

    expect(peer.requests("shutdown")).toHaveLength(1)
    expect(peer.notifications("exit")).toHaveLength(1)
    expect(peer.inputClosed).toBe(true)
    expect(peer.killed).toBe(0)
    expect(manager.statuses.get("test")?.state).toBe("stopped")
  })

  test("kills a server that ignores the exit notification", async () => {
    const { peer, manager } = await started()
    peer.onMessage = (message) => {
      if (message.method === "shutdown") peer.respond(message.id!, null)
    }
    peer.exitOnInputClose = false
    await manager.dispose()

    expect(peer.notifications("exit")).toHaveLength(1)
    expect(peer.killed).toBe(1)
    expect(manager.statuses.get("test")?.state).toBe("stopped")
  })

  test("records a server that cannot be started and answers nothing for it", async () => {
    const failures: LspServerStatus[] = []
    const { peer, manager } = setup({ onStartError: (server) => failures.push(server) })
    peer.onMessage = (message) => {
      if (message.method === "initialize") peer.fail(message.id!, -32603, "No model configured")
    }
    manager.openDocument(DOCUMENT)
    await settle()

    expect(manager.statuses.get("test")).toMatchObject({ state: "failed", error: "No model configured" })
    expect(failures).toHaveLength(1)
    expect(failures[0]?.error).toBe("No model configured")
    // A server that never initialized has no capabilities, so nothing is asked of it.
    expect(await manager.completion(URI, POSITION)).toEqual([])
    expect(peer.requests("textDocument/completion")).toHaveLength(0)
    await manager.dispose()
  })

  test("fails a request when the server exits", async () => {
    const { peer, manager } = await started()
    peer.onMessage = () => {}
    const failure = failureOf(manager.completion(URI, POSITION))
    await settle()
    expect(peer.requests("textDocument/completion")).toHaveLength(1)

    peer.exit(1)
    expect((await failure)?.message).toContain("Connection closed")
    expect(manager.statuses.get("test")?.state).toBe("failed")
    await manager.dispose()
  })
})

import { afterEach, describe, expect, test } from "bun:test"
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  Transcript,
  addPermissionRequest,
  appendAssistantChunk,
  appendUserMessage,
  resolvePermissionRequest,
  type AgentSession,
} from "./agent/transcript.js"
import { IdeApp, type AgentEntry, type LanguageService } from "./app.js"
import type { LspDiagnostic } from "./lsp/index.js"
import { pathToUri } from "./workspace/index.js"

const workspaces: string[] = []
const scenes: TestRendererSetup[] = []

afterEach(async () => {
  for (const scene of scenes.splice(0)) await scene.dispose().catch(() => {})
  for (const dir of workspaces.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function workspace(): { root: string; main: string; readme: string } {
  const root = mkdtempSync(join(tmpdir(), "qenex-ide-app-"))
  workspaces.push(root)
  mkdirSync(join(root, "src"))
  const main = join(root, "src", "main.ts")
  const readme = join(root, "README.md")
  writeFileSync(main, "const greeting = 'hello'\nconsole.log(greeting)\n")
  writeFileSync(readme, "# Project\n")
  return { root, main, readme }
}

function fakeLanguageService(readme: string) {
  const calls: { method: string; args: unknown[] }[] = []
  const listeners = new Set<(uri: string, diagnostics: LspDiagnostic[]) => void>()
  const record = (method: string, ...args: unknown[]) => calls.push({ method, args })
  const service = {
    statuses: new Map(),
    openDocument: (document: unknown) => record("openDocument", document),
    changeDocument: (uri: string, version: number, text: string) => record("changeDocument", uri, version, text),
    saveDocument: (uri: string, text: string) => record("saveDocument", uri, text),
    closeDocument: (uri: string) => record("closeDocument", uri),
    getDiagnostics: () => [],
    onDiagnostics: (listener: (uri: string, diagnostics: LspDiagnostic[]) => void) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    completion: async () => {
      record("completion")
      return [{ label: "greeting", insertText: "greeting", detail: "const greeting: string" }]
    },
    hover: async () => {
      record("hover")
      return { contents: "**greeting**: string" }
    },
    definition: async () => {
      record("definition")
      return [{ uri: pathToUri(readme), range: { start: { line: 0, character: 2 }, end: { line: 0, character: 9 } } }]
    },
    references: async () => {
      record("references")
      return []
    },
    documentSymbols: async () => {
      record("documentSymbols")
      return []
    },
    workspaceSymbols: async () => {
      record("workspaceSymbols")
      return []
    },
    formatting: async () => {
      record("formatting")
      return []
    },
    rename: async () => {
      record("rename")
      return null
    },
    codeActions: async () => {
      record("codeActions")
      return []
    },
    dispose: async () => record("dispose"),
    publish(uri: string, diagnostics: LspDiagnostic[]) {
      for (const listener of listeners) listener(uri, diagnostics)
    },
    calls,
  }
  return service
}

function fakeAgent(label: string) {
  const transcript = new Transcript()
  const answered: { id: string; optionId: string }[] = []
  let busy = false
  let turns = 0
  let opens = 0
  const session: AgentSession = {
    id: "fake-session",
    kind: "acp",
    label,
    transcript,
    isBusy: () => busy,
    prompt: async (text) => {
      busy = true
      turns++
      transcript.update((items) => appendUserMessage(items, `user-${turns}`, text))
      transcript.update((items) =>
        appendAssistantChunk(items, `assistant-${turns}`, { text: `Reply ${turns} from ${label}` }),
      )
      busy = false
    },
    cancel: async () => {
      busy = false
    },
    respond: async (id, optionId) => {
      answered.push({ id, optionId })
      transcript.update((items) => resolvePermissionRequest(items, id, { optionId }))
    },
    dispose: async () => {},
  }
  const entry: AgentEntry = {
    id: "fake",
    label,
    kind: "acp",
    open: async () => {
      opens++
      await Promise.resolve()
      return session
    },
  }
  return { session, transcript, entry, answered, opens: () => opens }
}

async function setup(options: { withLanguageService?: boolean; withAgent?: boolean } = {}) {
  const files = workspace()
  // The renderer enables the kitty keyboard protocol by default. Without it Ctrl+Shift+P arrives as Ctrl+P.
  const scene = await createTestRenderer({ width: 120, height: 30, useMouse: true, kittyKeyboard: true })
  scenes.push(scene)
  const language = fakeLanguageService(files.readme)
  const agent = fakeAgent("Test Agent")
  const app = new IdeApp(scene.renderer, {
    workspaceRoot: files.root,
    initialFile: files.main,
    languageService: options.withLanguageService === false ? null : (language as unknown as LanguageService),
    agents: options.withAgent === false ? [] : [agent.entry],
    enableTerminal: false,
  })
  app.start()
  await scene.renderOnce()
  return { ...files, scene, app, language, agent }
}

function frame(scene: TestRendererSetup): string {
  return scene.captureCharFrame()
}

describe("IdeApp", () => {
  test("shows the file tree, the open file, the agent pane and the status bar", async () => {
    const { scene, app } = await setup()
    const text = frame(scene)

    expect(text).toContain("src")
    expect(text).toContain("README.md")
    expect(text).toContain("main.ts")
    expect(text).toContain("const greeting = 'hello'")
    expect(text).toContain("AGENT")
    expect(text).toContain("EDITOR")
    expect(text).toContain("Ln 1, Col 1")
    expect(text).toContain("typescript")
    await app.dispose()
  })

  test("sends the open document to the language server and forwards edits", async () => {
    const { scene, app, language, main } = await setup()
    expect(language.calls[0]).toEqual({
      method: "openDocument",
      args: [
        {
          uri: pathToUri(main),
          languageId: "typescript",
          version: 1,
          text: "const greeting = 'hello'\nconsole.log(greeting)\n",
        },
      ],
    })

    await scene.mockInput.typeText("x")
    await scene.renderOnce()
    const changes = language.calls.filter((call) => call.method === "changeDocument")
    expect(changes).toHaveLength(1)
    expect(changes[0]!.args[1]).toBe(2)
    expect(String(changes[0]!.args[2])).toStartWith("xconst greeting")
    expect(frame(scene)).toContain("xconst greeting")
    await app.dispose()
  })

  test("saves the active file", async () => {
    const { scene, app, main, language } = await setup()
    await scene.mockInput.typeText("/")
    await scene.renderOnce()
    expect(frame(scene)).toContain("●")

    scene.mockInput.pressKey("s", { ctrl: true })
    await scene.renderOnce()
    expect(await Bun.file(main).text()).toStartWith("/const greeting")
    expect(language.calls.some((call) => call.method === "saveDocument")).toBe(true)
    expect(frame(scene)).not.toContain("●")
    await app.dispose()
  })

  test("shows completions and inserts the accepted one", async () => {
    const { scene, app } = await setup()
    scene.mockInput.pressKey(" ", { ctrl: true })
    await scene.flush()
    await scene.renderOnce()
    expect(frame(scene)).toContain("greeting")
    expect(frame(scene)).toContain("const greeting: string")

    scene.mockInput.pressEnter()
    await scene.renderOnce()
    // The caret was at the start of the file, where no word precedes it, so the label is inserted as typed.
    expect(frame(scene)).toContain("greetingconst greeting = 'hello'")
    await app.dispose()
  })

  test("shows hover and goes to a definition in another file", async () => {
    const { scene, app, readme } = await setup()
    scene.mockInput.pressKey("k", { meta: true })
    await scene.flush()
    await scene.renderOnce()
    expect(frame(scene)).toContain("**greeting**: string")

    scene.mockInput.pressKey("F12")
    await scene.flush()
    await scene.renderOnce()
    expect(frame(scene)).toContain("# Project")
    expect(await Bun.file(readme).text()).toBe("# Project\n")
    await app.dispose()
  })

  test("marks diagnostics in the gutter, counts them and lists them", async () => {
    const { scene, app, main, language } = await setup()
    language.publish(pathToUri(main), [
      {
        range: { start: { line: 1, character: 0 }, end: { line: 1, character: 7 } },
        severity: 1,
        message: "Cannot find name 'consle'",
      },
      {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
        severity: 2,
        message: "Unused variable",
      },
    ])
    await scene.renderOnce()
    const text = frame(scene)
    expect(text).toContain("●")
    expect(text).toContain("✗ 1")
    expect(text).toContain("! 1")

    scene.mockInput.pressKey("d", { meta: true })
    await scene.renderOnce()
    expect(frame(scene)).toContain("PROBLEMS (2)")
    expect(frame(scene)).toContain("Cannot find name 'consle'")
    await app.dispose()
  })

  test("finds a file with the quick pick", async () => {
    const { scene, app } = await setup()
    scene.mockInput.pressKey("p", { ctrl: true })
    await scene.renderOnce()
    expect(frame(scene)).toContain("Go to file")

    await scene.mockInput.typeText("readme")
    await scene.renderOnce()
    scene.mockInput.pressEnter()
    await scene.renderOnce()
    expect(frame(scene)).toContain("# Project")
    expect(frame(scene)).toContain("markdown")
    await app.dispose()
  })

  test("runs a command from the command palette", async () => {
    const { scene, app } = await setup()
    scene.mockInput.pressKey("p", { ctrl: true, shift: true })
    await scene.renderOnce()
    expect(frame(scene)).toContain("Commands")

    await scene.mockInput.typeText("toggle files")
    await scene.renderOnce()
    scene.mockInput.pressEnter()
    await scene.renderOnce()
    expect(frame(scene)).not.toContain("README.md")
    await app.dispose()
  })

  test("talks to an agent and answers its permission request with a digit", async () => {
    const { scene, app, agent } = await setup()
    scene.mockInput.pressKey("4", { ctrl: true })
    await scene.flush()
    await scene.renderOnce()
    expect(frame(scene)).toContain("AGENT · Test Agent")

    await scene.mockInput.typeText("explain this")
    scene.mockInput.pressEnter()
    await scene.flush()
    await scene.renderOnce()
    const text = frame(scene)
    expect(text).toContain("explain this")
    expect(text).toContain("Reply 1 from Test Agent")

    agent.transcript.update((items) =>
      addPermissionRequest(items, {
        id: "permission:tool-1",
        title: "Run npm test",
        detail: "in the workspace",
        options: [
          { id: "allow", label: "Allow", kind: "allow_once" },
          { id: "deny", label: "Deny", kind: "reject_once" },
        ],
      }),
    )
    await scene.renderOnce()
    expect(frame(scene)).toContain("Run npm test")
    expect(frame(scene)).toContain("Permission: press 1-2")

    scene.mockInput.pressKey("2")
    await scene.flush()
    await scene.renderOnce()
    expect(agent.answered).toEqual([{ id: "permission:tool-1", optionId: "deny" }])
    expect(frame(scene)).toContain("Deny")
    await app.dispose()
  })

  test("starts the agent once when it is focused and prompted before it has started", async () => {
    const { scene, app, agent } = await setup()
    scene.mockInput.pressKey("4", { ctrl: true })
    await scene.mockInput.typeText("explain this")
    scene.mockInput.pressEnter()
    await scene.flush()
    await scene.renderOnce()

    expect(agent.opens()).toBe(1)
    expect(frame(scene)).toContain("Reply 1 from Test Agent")
    await app.dispose()
  })

  test("works without a language server or an agent", async () => {
    const { scene, app } = await setup({ withLanguageService: false, withAgent: false })
    scene.mockInput.pressKey(" ", { ctrl: true })
    await scene.flush()
    await scene.renderOnce()
    expect(frame(scene)).toContain("No agent session yet")

    scene.mockInput.pressKey("4", { ctrl: true })
    await scene.mockInput.typeText("hello")
    scene.mockInput.pressEnter()
    await scene.flush()
    await scene.renderOnce()
    expect(frame(scene)).toContain("No agent is configured")
    await app.dispose()
  })

  test("releases everything on dispose", async () => {
    const { scene, app, language } = await setup()
    await app.dispose()
    await app.dispose()
    expect(language.calls.some((call) => call.method === "dispose")).toBe(true)
    await scene.renderOnce()
    expect(frame(scene).trim()).toBe("")
  })
})

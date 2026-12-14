#!/usr/bin/env bun

import { createCliRenderer } from "@opentui/core"
import { appendFileSync, statSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { AcpClient } from "./acp/index.js"
import { IdeApp, type AgentEntry } from "./app.js"
import { loadIdeConfig, toAcpMcpServers, type IdeConfig } from "./config.js"
import { LspManager } from "./lsp/index.js"
import { QenexAgentSession, QenexClient } from "./qenex/index.js"
import { VERSION } from "./version.js"
import { canonicalPath } from "./workspace/uri.js"

export { VERSION }

const USAGE = `qenex-ide ${VERSION}

Usage: qenex-ide [path] [options]

  path              A file or folder to open. Defaults to the current directory.

Options:
  --no-terminal     Start without the integrated terminal.
  --smoke           Render one frame without a terminal and exit. Prints the frame.
  --version         Print the version.
  --help            Print this help.

Environment:
  QENEX_IDE_CONFIG  Path to the user config file.
  QENEX_IDE_LOG     Path to a file that receives language server and agent diagnostics.
`

interface CliOptions {
  target: string
  enableTerminal: boolean
  smoke: boolean
  help: boolean
  version: boolean
}

export function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = { target: ".", enableTerminal: true, smoke: false, help: false, version: false }
  for (const arg of argv) {
    switch (arg) {
      case "--no-terminal":
        options.enableTerminal = false
        break
      case "--smoke":
        options.smoke = true
        break
      case "--help":
      case "-h":
        options.help = true
        break
      case "--version":
      case "-v":
        options.version = true
        break
      default:
        if (arg.startsWith("-")) throw new Error(`Unknown option ${arg}`)
        options.target = arg
    }
  }
  return options
}

/** Resolves the CLI target to a workspace root and, when it is a file, the file to open. */
export function resolveTarget(target: string): { workspaceRoot: string; initialFile?: string } {
  const absolute = canonicalPath(resolve(target))
  let isDirectory = false
  try {
    isDirectory = statSync(absolute).isDirectory()
  } catch {
    throw new Error(`Cannot open ${absolute}: no such file or directory`)
  }
  return isDirectory ? { workspaceRoot: absolute } : { workspaceRoot: dirname(absolute), initialFile: absolute }
}

/** Writes diagnostics to `$QENEX_IDE_LOG` when it is set, and nowhere otherwise. */
export function createLogger(): (text: string) => void {
  const path = process.env.QENEX_IDE_LOG
  if (!path) return () => {}
  return (text) => {
    try {
      appendFileSync(path, text.endsWith("\n") ? text : `${text}\n`, "utf8")
    } catch {
      // Logging must never take the IDE down.
    }
  }
}

/** Builds the list of agents the IDE can switch between from the config. */
export function createAgentEntries(
  config: IdeConfig,
  app: IdeApp,
  workspaceRoot: string,
  log: (text: string) => void,
): AgentEntry[] {
  const entries: AgentEntry[] = []
  const mcpServers = toAcpMcpServers(config.mcpServers)
  const host = {
    readTextFile: (path: string, line?: number, limit?: number) => app.readTextFile(path, line, limit),
    writeTextFile: (path: string, content: string) => app.writeTextFile(path, content),
  }

  for (const [id, agent] of Object.entries(config.agents ?? {})) {
    if (agent.enabled === false) continue
    entries.push({
      id,
      label: agent.label ?? id,
      kind: "acp",
      open: async () => {
        const client = new AcpClient({
          command: agent.command,
          args: agent.args,
          env: agent.env,
          cwd: workspaceRoot,
          host,
          mcpServers,
          clientInfo: { name: "qenex-ide", title: "QENEX IDE", version: VERSION },
          onStderr: (text) => log(`[${id}] ${text}`),
          onLog: (text) => log(`[${id}] ${text}`),
        })
        try {
          await client.start()
          return await client.newSession()
        } catch (error) {
          await client.dispose().catch(() => {})
          throw error
        }
      },
    })
  }

  const qenex = config.qenex
  if (qenex?.enabled !== false && qenex?.url) {
    entries.push({
      id: "qenex",
      label: qenex.label ?? "QENEX",
      kind: "qenex",
      open: async () =>
        QenexAgentSession.open({
          client: new QenexClient({
            baseUrl: qenex.url,
            username: qenex.username,
            password: qenex.password,
            token: qenex.token,
            onLog: (text) => log(`[qenex] ${text}`),
          }),
          label: qenex.label ?? "QENEX",
          onLog: (text) => log(`[qenex] ${text}`),
        }),
    })
  }
  return entries
}

/** Renders one frame of the IDE without a terminal, to prove the executable works end to end. */
async function smoke(target: string): Promise<number> {
  const { createTestRenderer } = await import("@opentui/core/testing")
  const { workspaceRoot, initialFile } = resolveTarget(target)
  const scene = await createTestRenderer({ width: 120, height: 32, useMouse: true })
  const app = new IdeApp(scene.renderer, { workspaceRoot, initialFile, enableTerminal: false })
  try {
    app.start()
    await scene.renderOnce()
    await app.flushHighlights()
    await scene.renderOnce()
    process.stdout.write(`${scene.captureCharFrame()}\n`)
    return 0
  } finally {
    await app.dispose()
    await scene.dispose()
  }
}

async function run(options: CliOptions): Promise<void> {
  const { workspaceRoot, initialFile } = resolveTarget(options.target)
  const config = loadIdeConfig(workspaceRoot)
  const log = createLogger()

  const renderer = await createCliRenderer({ exitOnCtrlC: false, targetFps: 30, exitSignals: [] })
  let app: IdeApp | null = null
  let shuttingDown = false
  const shutdown = async (code: number) => {
    if (shuttingDown) return
    shuttingDown = true
    try {
      await app?.dispose()
    } finally {
      renderer.destroy()
      await renderer.closed.catch(() => {})
    }
    process.exit(code)
  }

  // The app is built before the language service so the service can call back into it.
  const languageService = new LspManager({
    workspaceRoot,
    servers: config.lsp?.servers,
    onLog: (serverId, text) => log(`[lsp:${serverId}] ${text}`),
    onStartError: (server) =>
      app?.notify(`Language server ${server.id} did not start: ${server.error ?? "unknown error"}`),
    applyEdit: (edit) => (app ? app.applyWorkspaceEdit(edit) : Promise.resolve(false)),
  })
  app = new IdeApp(renderer, {
    workspaceRoot,
    initialFile,
    languageService,
    enableTerminal: options.enableTerminal,
    onQuit: () => void shutdown(0),
  })
  // Agents need the app's file access, which exists only after construction.
  app.setAgents(createAgentEntries(config, app, workspaceRoot, log))

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => void shutdown(0))
  }
  process.on("uncaughtException", (error) => {
    log(`uncaught: ${error.stack ?? error.message}`)
    void shutdown(1)
  })
  process.on("unhandledRejection", (reason) => {
    log(`unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`)
  })

  renderer.start()
  app.start()
}

/**
 * Whether this module is the program the user started. `import.meta.main` is false in an
 * executable built with `Bun.build({ compile })`, which `scripts/build.ts` uses, so the
 * entry is also recognized by comparing this module with `process.argv[1]`.
 */
function isEntry(): boolean {
  if (import.meta.main) return true
  const entry = process.argv[1]
  return entry !== undefined && fileURLToPath(import.meta.url) === resolve(entry)
}

if (isEntry()) {
  try {
    const options = parseArgs(process.argv.slice(2))
    if (options.help) {
      process.stdout.write(USAGE)
    } else if (options.version) {
      process.stdout.write(`${VERSION}\n`)
    } else if (options.smoke) {
      process.exit(await smoke(options.target))
    } else {
      await run(options)
    }
  } catch (error) {
    process.stderr.write(`qenex-ide: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
}

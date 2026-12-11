import { EmbeddedTerminalRenderable, type CliRenderer } from "@opentui/core"

export interface TerminalPaneOptions {
  cwd: string
  shell?: string
  env?: Record<string, string>
}

interface ShellProcess {
  terminal?: { write(data: Uint8Array): void; resize(cols: number, rows: number): void; close(): void }
  kill(signal?: number | string): void
  exited: Promise<number>
}

declare const Bun: {
  Terminal?: unknown
  spawn(
    command: string[],
    options: {
      cwd: string
      env: Record<string, string | undefined>
      terminal: {
        cols: number
        rows: number
        data(pty: unknown, data: Uint8Array): void
      }
    },
  ): ShellProcess
}

/** The shell a new terminal starts, preferring the user's login shell. */
export function defaultShell(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SHELL) return env.SHELL
  if (process.platform === "win32") return env.ComSpec ?? "cmd.exe"
  return "/bin/sh"
}

/**
 * A shell running in an embedded terminal. The terminal emulator is native and the
 * shell is a Bun pseudo-terminal process, so both are released in `dispose`.
 */
export class TerminalPane {
  readonly root: EmbeddedTerminalRenderable
  private shell: ShellProcess | null = null
  private disposed = false

  constructor(renderer: CliRenderer, options: TerminalPaneOptions) {
    if (typeof Bun === "undefined" || typeof Bun.Terminal !== "function") {
      throw new Error("The integrated terminal needs Bun with Bun.Terminal support")
    }

    this.root = new EmbeddedTerminalRenderable(renderer, {
      id: "terminal",
      width: "100%",
      height: "100%",
      maxScrollback: 10_000,
      onData: (data) => this.shell?.terminal?.write(data),
      onTerminalResize: (cols, rows) => this.shell?.terminal?.resize(cols, rows),
    })

    const shell = Bun.spawn([options.shell ?? defaultShell()], {
      cwd: options.cwd,
      env: {
        ...process.env,
        ...options.env,
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
      },
      terminal: {
        cols: Math.max(1, this.root.width),
        rows: Math.max(1, this.root.height),
        data: (_pty, data) => {
          if (!this.disposed) this.root.write(data)
        },
      },
    })
    this.shell = shell
    void shell.exited.then(() => {
      if (this.shell === shell) this.shell = null
    })
  }

  /** True once the shell has exited. */
  get exited(): boolean {
    return this.shell === null
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const shell = this.shell
    this.shell = null
    if (!shell) return
    shell.kill()
    shell.terminal?.close()
    const forceKill = setTimeout(() => shell.kill("SIGKILL"), 250)
    try {
      await shell.exited
    } finally {
      clearTimeout(forceKill)
    }
  }
}

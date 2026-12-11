import { spawn, type ChildProcess } from "node:child_process"
import { statSync } from "node:fs"
import { delimiter, isAbsolute, join } from "node:path"
import type { Writable } from "node:stream"

import type { MessageSink, MessageSource } from "./connection.js"

export interface ProcessOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
}

export interface ChildProcessHandle {
  readonly pid: number | undefined
  /** Decoded stdout. */
  readonly stdout: MessageSource
  /** The peer's diagnostics. LSP and ACP both reserve stdout for protocol traffic. */
  readonly stderr: MessageSource
  readonly stdin: MessageSink
  /** Resolves when the process exits; rejects when it could not be started. */
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  /** Terminates the process. Safe to call more than once. */
  kill(signal?: NodeJS.Signals): void
  /** Closes stdin, which is how both protocols ask a peer to shut down. */
  closeInput(): void
}

/** How a protocol client starts its peer. Tests substitute an in-memory process. */
export type SpawnProcess = typeof spawnProcess

const IS_WINDOWS = process.platform === "win32"
const WINDOWS_SHELL_EXTENSIONS = [".cmd", ".bat"]

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function executableCandidates(command: string, env: NodeJS.ProcessEnv): string[] {
  if (!IS_WINDOWS) return [command]
  if (/\.[A-Za-z0-9]+$/.test(command)) return [command]
  const extensions = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
  return [command, ...extensions.map((extension) => command + extension.toLowerCase())]
}

/**
 * Finds the executable `command` names, the way a shell would: an explicit path is used
 * as given, a bare name is searched along `PATH`. Returns null when nothing matches.
 */
export function resolveExecutable(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (command === "") return null
  const hasPath = command.includes("/") || (IS_WINDOWS && command.includes("\\"))
  if (hasPath || isAbsolute(command)) {
    return executableCandidates(command, env).find(isFile) ?? null
  }
  const pathDirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean)
  for (const dir of pathDirs) {
    for (const candidate of executableCandidates(join(dir, command), env)) {
      if (isFile(candidate)) return candidate
    }
  }
  return null
}

/**
 * Quotes one argument for a `cmd.exe /c` command line. The batch shim forwards the line
 * to a program that parses it with the CommandLineToArgvW rules, so quotes and the
 * backslashes before them are escaped that way.
 *
 * `cmd.exe` still expands `%NAME%` inside quotes; an argument that contains `%` is
 * passed through unchanged and may be altered by the shell.
 */
export function quoteWindowsArgument(value: string): string {
  if (value.length > 0 && !/[\s"]/.test(value) && !value.endsWith("\\")) return value
  const escaped = value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")
  return `"${escaped}"`
}

export function buildWindowsShellCommand(command: string, args: readonly string[]): { file: string; args: string[] } {
  // The command is always quoted: under `/s`, `cmd.exe` strips the outer pair of quotes
  // and then needs the program itself to be quoted when its path contains spaces.
  const line = [`"${command}"`, ...args.map(quoteWindowsArgument)].join(" ")
  return {
    file: env("ComSpec") ?? "cmd.exe",
    args: ["/d", "/s", "/v:off", "/c", `"${line}"`],
  }
}

function env(name: string): string | undefined {
  return process.env[name] ?? process.env[name.toUpperCase()] ?? process.env[name.toLowerCase()]
}

class Source implements MessageSource {
  private readonly dataListeners: ((chunk: Uint8Array) => void)[] = []
  private readonly endListeners: (() => void)[] = []
  private readonly errorListeners: ((error: unknown) => void)[] = []
  private ended = false

  onData(listener: (chunk: Uint8Array) => void): void {
    this.dataListeners.push(listener)
  }

  onEnd(listener: () => void): void {
    this.endListeners.push(listener)
  }

  onError(listener: (error: unknown) => void): void {
    this.errorListeners.push(listener)
  }

  emitData(chunk: Uint8Array): void {
    for (const listener of this.dataListeners) listener(chunk)
  }

  /** Ends once, whether the pipe ended or was closed (a killed process closes without ending). */
  emitEnd(): void {
    if (this.ended) return
    this.ended = true
    for (const listener of this.endListeners) listener()
  }

  emitError(error: unknown): void {
    for (const listener of this.errorListeners) listener(error)
  }
}

function pipeInto(stream: NodeJS.ReadableStream | null, source: Source): void {
  stream?.on("data", (chunk: Uint8Array) => source.emitData(chunk))
  stream?.on("end", () => source.emitEnd())
  stream?.on("close", () => source.emitEnd())
  stream?.on("error", (error: unknown) => source.emitError(error))
}

function sinkFromStream(stream: Writable | null): MessageSink {
  return {
    write(chunk: Uint8Array): Promise<void> {
      if (!stream || stream.destroyed) return Promise.reject(new Error("Process input is closed"))
      return new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          stream.removeListener("error", onError)
          stream.removeListener("close", onClose)
          stream.removeListener("drain", onDrain)
        }
        const onError = (error: unknown) => {
          cleanup()
          reject(error instanceof Error ? error : new Error(String(error)))
        }
        const onClose = () => {
          cleanup()
          reject(new Error("Process input closed before the message was written"))
        }
        const onDrain = () => {
          cleanup()
          resolve()
        }
        stream.on("error", onError)
        stream.on("close", onClose)
        if (stream.write(chunk)) {
          cleanup()
          resolve()
        } else {
          stream.on("drain", onDrain)
        }
      })
    },
  }
}

/**
 * Reports a peer's diagnostics stream as text, one trimmed chunk at a time. Both protocols
 * reserve stdout for messages, so this is how a server's or an agent's stderr is logged.
 */
export function pipeText(source: MessageSource, onText: (text: string) => void): void {
  const decoder = new TextDecoder()
  source.onData((chunk) => {
    const text = decoder.decode(chunk, { stream: true }).trim()
    if (text !== "") onText(text)
  })
}

/**
 * Starts a protocol peer as a child process with piped stdio.
 *
 * On Windows, `.cmd` and `.bat` shims (what npm installs for JS-based language servers
 * and agents) are started through `cmd.exe`; Node refuses to run them directly.
 */
export function spawnProcess(
  command: string,
  args: readonly string[] = [],
  options: ProcessOptions = {},
): ChildProcessHandle {
  const env = options.env ?? process.env
  const resolved = resolveExecutable(command, env)
  const needsShell =
    IS_WINDOWS && resolved !== null && WINDOWS_SHELL_EXTENSIONS.some((ext) => resolved.toLowerCase().endsWith(ext))

  let file: string
  let spawnArgs: string[]
  if (needsShell) {
    const shell = buildWindowsShellCommand(resolved, args)
    file = shell.file
    spawnArgs = shell.args
  } else {
    file = resolved ?? command
    spawnArgs = [...args]
  }

  const child: ChildProcess = spawn(file, spawnArgs, {
    cwd: options.cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    // The `/c` argument is a complete command line that `buildWindowsShellCommand`
    // already quoted; Node must pass it through instead of quoting it again.
    windowsVerbatimArguments: needsShell,
  })

  const stdout = new Source()
  const stderr = new Source()
  pipeInto(child.stdout, stdout)
  pipeInto(child.stderr, stderr)

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    let settled = false
    const settle = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return
      settled = true
      resolve({ code, signal })
    }
    child.once("error", (error) => {
      if (settled) return
      settled = true
      // A process that never started has no pipes; report it on both sources so a
      // connection built on them closes with the reason.
      stdout.emitError(error)
      stderr.emitError(error)
      reject(error)
    })
    child.once("exit", (code, signal) => settle(code, signal))
    child.once("close", (code, signal) => settle(code, signal))
  })
  // Callers observe a failed start through the sources or by awaiting `exited`.
  void exited.catch(() => {})

  return {
    pid: child.pid,
    stdout,
    stderr,
    stdin: sinkFromStream(child.stdin),
    exited,
    kill(signal?: NodeJS.Signals): void {
      if (child.exitCode !== null || child.signalCode !== null) return
      child.kill(signal)
    },
    closeInput(): void {
      child.stdin?.end()
    },
  }
}

/**
 * Waits for the process to exit and reports whether it did. A process that could not be
 * started counts as exited, so a caller can decide when to kill a peer that ignores a
 * shutdown request.
 */
export async function waitForExit(handle: ChildProcessHandle, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs)
  })
  try {
    return await Promise.race([
      handle.exited.then(
        () => true,
        () => true,
      ),
      timeout,
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

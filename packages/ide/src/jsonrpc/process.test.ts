import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createContentLengthDecoder, encodeContentLength } from "./framing.js"
import { buildWindowsShellCommand, quoteWindowsArgument, resolveExecutable, spawnProcess } from "./process.js"

const IS_WINDOWS = process.platform === "win32"
const temporaryDirs: string[] = []

/** Some sandboxes refuse to start `cmd.exe`; the shim path cannot be exercised there. */
async function canSpawnCmd(): Promise<boolean> {
  if (!IS_WINDOWS) return false
  const probe = spawnProcess("cmd", ["/d", "/s", "/c", "exit", "0"])
  let stderr = ""
  probe.stderr.onData((chunk) => (stderr += new TextDecoder().decode(chunk)))
  const exit = await probe.exited.catch(() => null)
  return exit?.code === 0 && !stderr.includes("Network access is denied")
}

const CMD_AVAILABLE = await canSpawnCmd()

function temporaryDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "qenex-ide-process-"))
  temporaryDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function collect(source: {
  onData: (listener: (chunk: Uint8Array) => void) => void
  onEnd: (listener: () => void) => void
}): {
  text: () => string
  done: Promise<void>
} {
  const chunks: Uint8Array[] = []
  const done = new Promise<void>((resolve) => source.onEnd(resolve))
  source.onData((chunk) => chunks.push(chunk))
  return {
    text: () => new TextDecoder().decode(Buffer.concat(chunks)),
    done,
  }
}

describe("resolveExecutable", () => {
  test("finds a command on PATH", () => {
    const runtime = IS_WINDOWS ? "cmd" : "sh"
    expect(resolveExecutable(runtime)).not.toBeNull()
  })

  test("accepts an explicit path and rejects a missing one", () => {
    expect(resolveExecutable(process.execPath)).toBe(process.execPath)
    expect(resolveExecutable(join(temporaryDir(), "missing-binary"))).toBeNull()
  })

  test("returns null for an empty command and for a name that is not installed", () => {
    expect(resolveExecutable("")).toBeNull()
    expect(resolveExecutable("qenex-ide-definitely-not-installed")).toBeNull()
  })

  test("resolves a bare name against a custom PATH", () => {
    const dir = temporaryDir()
    const name = IS_WINDOWS ? "tool.cmd" : "tool"
    writeFileSync(join(dir, name), "")
    const env = { ...process.env, PATH: dir }
    expect(resolveExecutable("tool", env)).toBe(join(dir, name))
  })
})

describe("quoteWindowsArgument", () => {
  test("leaves a plain argument unquoted", () => {
    expect(quoteWindowsArgument("--stdio")).toBe("--stdio")
    expect(quoteWindowsArgument("C:\\tools\\server.exe")).toBe("C:\\tools\\server.exe")
  })

  test("quotes whitespace and escapes quotes", () => {
    expect(quoteWindowsArgument("two words")).toBe('"two words"')
    expect(quoteWindowsArgument('say "hi"')).toBe('"say \\"hi\\""')
  })

  test("doubles backslashes only before a quote or at the end", () => {
    expect(quoteWindowsArgument("C:\\dir with space\\")).toBe('"C:\\dir with space\\\\"')
    expect(quoteWindowsArgument('a\\"b')).toBe('"a\\\\\\"b"')
  })

  test("builds a cmd.exe command line", () => {
    const command = buildWindowsShellCommand("C:\\tools\\server.cmd", ["--stdio", "a b"])
    expect(command.args.slice(0, 4)).toEqual(["/d", "/s", "/v:off", "/c"])
    expect(command.args[4]).toBe('""C:\\tools\\server.cmd" --stdio "a b""')
  })
})

describe("spawnProcess", () => {
  test("pipes stdin to stdout", async () => {
    const child = spawnProcess(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"])
    const output = collect(child.stdout)
    const decoder = createContentLengthDecoder()
    const messages = [
      { jsonrpc: "2.0" as const, id: 1, method: "one" },
      { jsonrpc: "2.0" as const, method: "two", params: { text: "héllo ✓" } },
    ]
    for (const message of messages) await child.stdin.write(encodeContentLength(message))
    child.closeInput()

    await output.done
    await expect(child.exited).resolves.toMatchObject({ code: 0 })
    expect(decoder.push(Buffer.concat([]))).toEqual([])
    expect(output.text()).toBe(
      messages.map((message) => new TextDecoder().decode(encodeContentLength(message))).join(""),
    )
  })

  test("passes arguments and the working directory to the child", async () => {
    const dir = temporaryDir()
    const child = spawnProcess(
      process.execPath,
      ["-e", "process.stdout.write(JSON.stringify([process.argv.slice(2), process.cwd()]))"],
      {
        cwd: dir,
      },
    )
    const output = collect(child.stdout)
    await output.done
    const [args, cwd] = JSON.parse(output.text()) as [string[], string]
    expect(args).toEqual([])
    expect(cwd.toLowerCase()).toBe(dir.toLowerCase())
  })

  test("reports a process that cannot be started", async () => {
    const child = spawnProcess(join(temporaryDir(), "missing-binary"))
    const errors: unknown[] = []
    child.stdout.onError((error) => errors.push(error))
    await expect(child.exited).rejects.toThrow()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(errors).toHaveLength(1)
    expect(child.pid).toBeUndefined()
  })

  test("collects stderr separately from stdout", async () => {
    const child = spawnProcess(process.execPath, [
      "-e",
      "process.stdout.write('out'); process.stderr.write('err'); setTimeout(() => process.exit(0), 50)",
    ])
    const stdout = collect(child.stdout)
    const stderr = collect(child.stderr)
    await child.exited
    await Promise.all([stdout.done, stderr.done])
    expect(stdout.text()).toBe("out")
    expect(stderr.text()).toBe("err")
  })

  test("kill terminates a running process and is safe to repeat", async () => {
    const child = spawnProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"])
    expect(child.pid).toBeTypeOf("number")
    child.kill()
    child.kill()
    const exit = await child.exited
    expect(exit.code === null || exit.code !== 0 || exit.signal !== null).toBe(true)
  })

  test("rejects writes after the input is closed", async () => {
    const child = spawnProcess(process.execPath, ["-e", "process.stdin.resume()"])
    child.closeInput()
    await new Promise((resolve) => setTimeout(resolve, 20))
    await expect(child.stdin.write(new Uint8Array([1]))).rejects.toThrow()
    child.kill()
    await child.exited
  })

  test.skipIf(!CMD_AVAILABLE)("runs a .cmd shim with arguments that need quoting", async () => {
    const dir = temporaryDir()
    writeFileSync(join(dir, "print-args.js"), "process.stdout.write(JSON.stringify(process.argv.slice(2)))\n")
    writeFileSync(join(dir, "print-args.cmd"), `@"${process.execPath}" "%~dp0print-args.js" %*\r\n`)
    const path = process.env.PATH ?? process.env.Path ?? ""

    const child = spawnProcess("print-args", ["--stdio", "two words", 'say "hi"', "C:\\dir\\"], {
      env: { ...process.env, PATH: `${dir};${path}` },
    })
    const output = collect(child.stdout)
    await expect(child.exited).resolves.toMatchObject({ code: 0 })
    await output.done
    expect(JSON.parse(output.text())).toEqual(["--stdio", "two words", 'say "hi"', "C:\\dir\\"])
  })
})

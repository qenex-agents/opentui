/**
 * Builds the IDE as one self-contained executable.
 *
 * Usage: bun scripts/build.ts [--outfile <path>] [--target <bun-target>] [--no-verify]
 *
 * The executable embeds the OpenTUI native library of the target platform and needs neither
 * Bun nor any file beside it. The library comes from the `@opentui/core-<platform>-<arch>`
 * package, which must be installed for the target: `bun install` installs the build
 * machine's, and `bun install --target <platform>` one for another platform.
 *
 * Unless `--no-verify` is given, a build for this machine runs its own `--smoke` mode, which
 * renders one frame without a terminal, so a broken executable fails the build.
 *
 * The compile goes through `Bun.build` rather than `bun build --compile` because the
 * tree-sitter worker has to be embedded as JavaScript: a compiled executable cannot
 * transpile the TypeScript source that OpenTUI resolves in this repository. A generated
 * tsconfig redirects the worker import to a JavaScript bundle. (A plugin cannot do this:
 * a path a plugin resolves is bundled as a module instead of embedded as a file.)
 */

import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..")

/** The module OpenTUI imports to embed its tree-sitter worker. */
const PARSER_WORKER = "@opentui/core/parser.worker"

interface Options {
  readonly outfile: string
  readonly target: Bun.Build.CompileTarget | undefined
  readonly verify: boolean
}

interface BuildTarget {
  readonly platform: "darwin" | "linux" | "win32"
  readonly arch: "arm64" | "x64"
  readonly libc: "glibc" | "musl" | undefined
  /** The Bun name of this target, which is also what `bun install --target` takes. */
  readonly name: Bun.Build.CompileTarget
}

/** Parses a Bun target such as `bun-linux-x64-musl`; `undefined` is this machine. */
function parseTarget(target: string | undefined): BuildTarget {
  if (target === undefined) {
    const platform = process.platform as BuildTarget["platform"]
    const arch = process.arch as BuildTarget["arch"]
    const libc = hostLibc()
    return { platform, arch, libc, name: bunTargetName(platform, arch, libc) }
  }
  const match = /^bun-(linux|windows|darwin)-(x64|arm64)(-musl)?$/.exec(target)
  if (!match) throw new Error(`Unsupported target ${target}; expected for example bun-linux-x64 or bun-darwin-arm64`)
  const platform: BuildTarget["platform"] = match[1] === "windows" ? "win32" : (match[1] as BuildTarget["platform"])
  const arch = match[2] as BuildTarget["arch"]
  const libc = platform === "linux" ? (match[3] === "-musl" ? "musl" : "glibc") : undefined
  return { platform, arch, libc, name: target as Bun.Build.CompileTarget }
}

function bunTargetName(
  platform: BuildTarget["platform"],
  arch: BuildTarget["arch"],
  libc: BuildTarget["libc"],
): Bun.Build.CompileTarget {
  const os = platform === "win32" ? "windows" : platform
  return `bun-${os}-${arch}${libc === "musl" ? "-musl" : ""}` as Bun.Build.CompileTarget
}

function hostLibc(): BuildTarget["libc"] {
  if (process.platform !== "linux") return undefined
  const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined
  return report?.header?.glibcVersionRuntime ? "glibc" : "musl"
}

function parseArgs(argv: readonly string[]): Options {
  let outfile: string | undefined
  let target: Bun.Build.CompileTarget | undefined
  let verify = true
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    const value = (): string => {
      const next = argv[++index]
      if (next === undefined) throw new Error(`${arg} needs a value`)
      return next
    }
    if (arg === "--outfile") outfile = value()
    else if (arg === "--target") target = value() as Bun.Build.CompileTarget
    else if (arg === "--no-verify") verify = false
    else throw new Error(`Unknown option ${arg}`)
  }
  const defaultName = process.platform === "win32" ? "qenex-ide.exe" : "qenex-ide"
  return { outfile: outfile === undefined ? join(packageDir, "dist", defaultName) : resolve(outfile), target, verify }
}

function run(command: string, args: readonly string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(command, args, { cwd: packageDir, encoding: "utf8", timeout: 10 * 60_000 })
  if (result.error) throw new Error(`${command} ${args.join(" ")} failed: ${result.error.message}`)
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" }
}

/** Fails with an explanation when the native library the executable must embed is not installed. */
function requireNativePackage(target: BuildTarget): void {
  const packageName = `@opentui/core-${target.platform}-${target.arch}${target.libc === "musl" ? "-musl" : ""}`
  // The platform package is an optional dependency of @opentui/core, so Bun installs it beside
  // that package rather than in a directory above the IDE.
  const core = corePackageDir()
  if (!resolves(packageName, packageDir) && (core === undefined || !resolves(packageName, core))) {
    throw new Error(
      `${packageName} is not installed, so the executable would have no native library to embed. ` +
        `Run \`bun install --target ${target.name}\` and build again.`,
    )
  }
}

function corePackageDir(): string | undefined {
  try {
    return dirname(Bun.resolveSync("@opentui/core/package.json", packageDir))
  } catch {
    return undefined
  }
}

function resolves(packageName: string, from: string): boolean {
  try {
    Bun.resolveSync(packageName, from)
    return true
  } catch {
    return false
  }
}

/**
 * The tree-sitter worker as JavaScript. OpenTUI embeds its worker as a file, and a compiled
 * executable cannot transpile the TypeScript source at run time, so the worker is bundled
 * first and embedded in place of the source.
 */
async function buildWorker(directory: string): Promise<string> {
  const entry = Bun.resolveSync(PARSER_WORKER, packageDir)
  if (entry.endsWith(".js")) return entry
  const result = await Bun.build({ entrypoints: [entry], outdir: directory, target: "bun", external: ["*.wasm"] })
  if (!result.success) throw new Error(`The parser worker build failed:\n${describeLogs(result.logs)}`)
  const output = join(directory, "parser.worker.js")
  if (!existsSync(output)) throw new Error(`The parser worker build did not produce ${output}`)
  return output
}

/** A tsconfig that points OpenTUI's worker import at the JavaScript bundle in `directory`. */
function writeStageTsconfig(directory: string, worker: string): string {
  const path = join(directory, "tsconfig.json")
  const relative = worker.startsWith(directory)
    ? `./${worker.slice(directory.length + 1).replaceAll("\\", "/")}`
    : worker
  writeFileSync(path, JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { [PARSER_WORKER]: [relative] } } }))
  return path
}

function describeLogs(logs: readonly { message: string }[]): string {
  return logs.map((log) => log.message).join("\n")
}

async function build(options: Options, target: BuildTarget): Promise<void> {
  requireNativePackage(target)
  mkdirSync(dirname(options.outfile), { recursive: true })
  const stage = join(dirname(options.outfile), "stage")
  rmSync(stage, { recursive: true, force: true })
  mkdirSync(stage, { recursive: true })
  try {
    const tsconfig = writeStageTsconfig(stage, await buildWorker(stage))
    const result = await Bun.build({
      entrypoints: [join(packageDir, "src", "main.ts")],
      target: "bun",
      compile: { outfile: options.outfile, ...(options.target === undefined ? {} : { target: options.target }) },
      // The library for one libc is embedded; naming it keeps the other one out of the executable.
      define: target.libc === undefined ? {} : { "process.env.OPENTUI_LIBC": JSON.stringify(target.libc) },
      tsconfig,
    })
    if (!result.success) throw new Error(`The executable build failed:\n${describeLogs(result.logs)}`)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

/** Runs the executable's own smoke mode: it renders one frame without a terminal and exits. */
function verify(outfile: string): number {
  const result = run(outfile, ["--smoke", packageDir])
  if (result.status !== 0) {
    throw new Error(`The executable did not pass its smoke test (exit code ${result.status}):\n${result.stderr}`)
  }
  return result.stdout.split("\n").filter((line) => line !== "").length
}

const options = parseArgs(process.argv.slice(2))
const target = parseTarget(options.target)
await build(options, target)
const megabytes = (statSync(options.outfile).size / (1024 * 1024)).toFixed(1)
const lines = options.verify && options.target === undefined ? verify(options.outfile) : undefined
console.log(
  `Built ${options.outfile} (${megabytes} MB)` +
    (lines === undefined ? "" : `; its smoke test rendered ${lines} lines`),
)

/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 QENEX LTD
 */

/**
 * Builds the portable forms:
 *
 * - `dist/cli.js`, the npm entry. It imports the two dependencies, so `npm install -g`
 *   resolves them, and it runs on Node 22 or newer, or on Bun, on any OS.
 * - `dist/qenex-eve-acp-<os>-<arch>[.exe]`, one self-contained executable per target.
 *   It embeds the dependencies and needs neither Node nor Bun.
 *
 * Usage:
 *
 *   bun scripts/build.ts                          cli.js and the host executable
 *   bun scripts/build.ts --all                    cli.js and every supported target
 *   bun scripts/build.ts --target bun-linux-x64   named targets, repeatable
 *   bun scripts/build.ts --npm-only               cli.js only, for the npm package
 */

import { spawnSync } from "node:child_process"
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"

interface BuildTarget {
  readonly name: string
  readonly os: "windows" | "macos" | "linux"
  readonly arch: "x64" | "arm64"
  readonly musl: boolean
}

const TARGETS: readonly BuildTarget[] = [
  { name: "bun-windows-x64", os: "windows", arch: "x64", musl: false },
  { name: "bun-windows-arm64", os: "windows", arch: "arm64", musl: false },
  { name: "bun-darwin-x64", os: "macos", arch: "x64", musl: false },
  { name: "bun-darwin-arm64", os: "macos", arch: "arm64", musl: false },
  { name: "bun-linux-x64", os: "linux", arch: "x64", musl: false },
  { name: "bun-linux-arm64", os: "linux", arch: "arm64", musl: false },
  { name: "bun-linux-x64-musl", os: "linux", arch: "x64", musl: true },
  { name: "bun-linux-arm64-musl", os: "linux", arch: "arm64", musl: true },
]

const MAGIC: Record<BuildTarget["os"], readonly (readonly number[])[]> = {
  windows: [[0x4d, 0x5a]],
  linux: [[0x7f, 0x45, 0x4c, 0x46]],
  macos: [
    [0xcf, 0xfa, 0xed, 0xfe],
    [0xce, 0xfa, 0xed, 0xfe],
    [0xca, 0xfe, 0xba, 0xbe],
  ],
}

const packageDir = resolve(import.meta.dir, "..")
const dist = join(packageDir, "dist")
const cli = join(dist, "cli.js")
const argumentsList = process.argv.slice(2)
const npmOnly = argumentsList.includes("--npm-only")
const all = argumentsList.includes("--all")
const requested = targetArguments(argumentsList)

for (const argument of argumentsList) {
  if (argument === "--npm-only" || argument === "--all" || argument.startsWith("--target")) continue
  throw new Error(`Unknown argument ${argument}. Use --all, --target <name> or --npm-only.`)
}

const selected = npmOnly ? [] : all ? TARGETS : requested.length > 0 ? requested.map(findTarget) : [hostTarget()]

rmSync(npmOnly ? cli : dist, { recursive: !npmOnly, force: true })
mkdirSync(dist, { recursive: true })

const result = await Bun.build({
  entrypoints: [join(packageDir, "src", "main.ts")],
  outdir: dist,
  target: "node",
  packages: "external",
  naming: { entry: "cli.js" },
})
if (!result.success) {
  throw new Error(`The Node build failed:\n${result.logs.map((log) => log.message).join("\n")}`)
}

const banner = "#!/usr/bin/env node\n"
writeFileSync(cli, banner + readFileSync(cli, "utf8").replace(/^#![^\n]*\n/, ""))
try {
  chmodSync(cli, 0o755)
} catch {
  // Windows has no executable bit.
}

const cliCheck = spawnSync("bun", [cli, "--version"], { encoding: "utf8" })
if (cliCheck.status !== 0) throw new Error(`cli.js did not answer --version:\n${cliCheck.stderr}`)
process.stdout.write(`cli: ${cliCheck.stdout.trim()}\n`)

for (const target of selected) {
  const output = artifactPath(target)
  const build = spawnSync(
    "bun",
    ["build", "--compile", `--target=${target.name}`, `--outfile=${output}`, join(packageDir, "src", "main.ts")],
    { cwd: packageDir, stdio: "inherit" },
  )
  if (build.status !== 0) throw new Error(`${target.name} did not build (exit code ${build.status})`)
  verifyMagic(output, target)
  process.stdout.write(`${basename(output)} (${megabytes(output)} MB)\n`)
}

if (selected.some((target) => target.name === hostTarget().name)) {
  const host = hostTarget()
  const output = artifactPath(host)
  const alias = aliasPath(host)
  copyFileSync(output, alias)
  if (host.os !== "windows") chmodSync(alias, 0o755)
  const version = spawnSync(alias, ["--version"], { encoding: "utf8" })
  if (version.status !== 0) throw new Error(`${basename(alias)} did not answer --version:\n${version.stderr}`)
  process.stdout.write(`${basename(alias)}: ${version.stdout.trim()}\n`)
}

function targetArguments(arguments_: readonly string[]): string[] {
  const values: string[] = []
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]!
    if (argument === "--target") {
      const value = arguments_[index + 1]
      if (!value) throw new Error("--target needs a name")
      values.push(value)
      index += 1
    } else if (argument.startsWith("--target=")) {
      values.push(argument.slice("--target=".length))
    }
  }
  return values
}

function findTarget(name: string): BuildTarget {
  const target = TARGETS.find((entry) => entry.name === name)
  if (!target) {
    throw new Error(`Unknown target ${name}. Supported: ${TARGETS.map((entry) => entry.name).join(", ")}`)
  }
  return target
}

function hostTarget(): BuildTarget {
  const os = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux"
  const arch = process.arch === "arm64" ? "arm64" : "x64"
  const musl = os === "linux" && isMusl()
  return findTarget(`bun-${os}-${arch}${musl ? "-musl" : ""}`)
}

function isMusl(): boolean {
  const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined
  if (report?.header?.glibcVersionRuntime !== undefined) return false
  return ["x86_64", "aarch64"].some((arch) => existsSync(`/lib/ld-musl-${arch}.so.1`))
}

function artifactPath(target: BuildTarget): string {
  return join(
    dist,
    `qenex-eve-acp-${target.os}-${target.arch}${target.musl ? "-musl" : ""}${target.os === "windows" ? ".exe" : ""}`,
  )
}

function aliasPath(target: BuildTarget): string {
  return join(dist, target.os === "windows" ? "qenex-eve-acp.exe" : "qenex-eve-acp")
}

function verifyMagic(path: string, target: BuildTarget): void {
  const bytes = [...readFileSync(path).subarray(0, 4)]
  const accepted = MAGIC[target.os].some((magic) => magic.every((value, index) => bytes[index] === value))
  if (!accepted) {
    throw new Error(
      `${basename(path)} is not a ${target.os} executable (magic ${bytes.map((b) => b.toString(16)).join(" ")})`,
    )
  }
}

function megabytes(path: string): string {
  return (statSync(path).size / (1024 * 1024)).toFixed(1)
}

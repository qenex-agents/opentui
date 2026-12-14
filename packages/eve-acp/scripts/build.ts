/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 QENEX LTD
 */

/**
 * Builds the two installable forms:
 *
 * - `dist/cli.js`, the npm entry. It imports the two dependencies, so `npm install -g`
 *   resolves them, and it runs on Node 22 or newer, or on Bun.
 * - `dist/qenex-eve-acp` (`dist/qenex-eve-acp.exe` on Windows), one file that embeds the
 *   dependencies and needs neither Node nor Bun.
 */

import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

const packageDir = resolve(import.meta.dir, "..")
const dist = join(packageDir, "dist")
const cli = join(dist, "cli.js")
const executable = join(dist, process.platform === "win32" ? "qenex-eve-acp.exe" : "qenex-eve-acp")
const npmOnly = process.argv.includes("--npm-only")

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

const compile = npmOnly
  ? { status: 0 }
  : spawnSync("bun", ["build", "--compile", `--outfile=${executable}`, join(packageDir, "src", "main.ts")], {
      cwd: packageDir,
      stdio: "inherit",
    })
if (compile.status !== 0) throw new Error(`The executable build failed with exit code ${compile.status}`)

const checks: readonly (readonly [string, readonly string[]])[] = [
  ["cli", [cli, "--version"]],
  ...(npmOnly ? [] : ([["executable", [executable, "--version"]]] as const)),
]
for (const [name, args] of checks) {
  const version = spawnSync(name === "cli" ? "bun" : args[0]!, name === "cli" ? args : args.slice(1), {
    encoding: "utf8",
  })
  if (version.status !== 0) throw new Error(`${name} did not answer --version:\n${version.stderr}`)
  process.stdout.write(`${name}: ${version.stdout.trim()}\n`)
}

if (!npmOnly) {
  const megabytes = (statSync(executable).size / (1024 * 1024)).toFixed(1)
  process.stdout.write(`Built ${executable} (${megabytes} MB)\n`)
}

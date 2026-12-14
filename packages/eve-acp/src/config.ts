/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 QENEX LTD
 */

/**
 * Command line and environment of the adapter. A flag wins over its environment variable,
 * and the environment variable wins over the default.
 */

export interface EveSettings {
  readonly baseUrl: string
  readonly username?: string
  readonly password?: string
  readonly token?: string
  readonly label?: string
  readonly idleTimeoutMs?: number
}

export interface EndpointSettings {
  readonly host: string
  readonly port: number
  readonly token: string
  readonly allowedHosts: readonly string[]
  readonly maxConnections: number
  readonly idleTimeoutMs: number
}

export type Command =
  | { readonly kind: "help" }
  | { readonly kind: "version" }
  | { readonly kind: "stdio"; readonly eve: EveSettings }
  | { readonly kind: "serve"; readonly eve: EveSettings; readonly endpoint: EndpointSettings }

const DEFAULT_PORT = 3477
const DEFAULT_MAX_CONNECTIONS = 8
const DEFAULT_ENDPOINT_IDLE_TIMEOUT_MS = 30 * 60_000
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 30_000

export function parseCommand(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Command {
  let serve = false
  const flags = new Map<string, string>()

  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!
    if (argument === "--help" || argument === "-h") return { kind: "help" }
    if (argument === "--version" || argument === "-v") return { kind: "version" }
    if (argument === "--serve") {
      serve = true
      continue
    }
    if (!argument.startsWith("--")) throw new Error(`Unknown argument: ${argument}`)
    const equals = argument.indexOf("=")
    const name = equals === -1 ? argument.slice(2) : argument.slice(2, equals)
    const value = equals === -1 ? argv[++index] : argument.slice(equals + 1)
    if (value === undefined) throw new Error(`--${name} needs a value`)
    flags.set(name, value)
  }

  const pick = (name: string, variable: string): string | undefined => flags.get(name) ?? env[variable]
  const baseUrl = pick("url", "QENEX_EVE_URL")?.trim()
  if (baseUrl === undefined || baseUrl === "") {
    throw new Error("Set the agent URL with --url or QENEX_EVE_URL, for example http://127.0.0.1:3001.")
  }

  const eve: EveSettings = {
    baseUrl,
    username: emptyToUndefined(pick("username", "QENEX_EVE_USERNAME")),
    password: pick("password", "QENEX_EVE_PASSWORD"),
    token: emptyToUndefined(pick("bearer", "QENEX_EVE_TOKEN")),
    label: emptyToUndefined(pick("label", "QENEX_EVE_LABEL")),
    idleTimeoutMs: numberOption(
      pick("stream-idle-timeout-ms", "QENEX_EVE_STREAM_IDLE_TIMEOUT_MS"),
      DEFAULT_STREAM_IDLE_TIMEOUT_MS,
    ),
  }

  if (!serve) return { kind: "stdio", eve }

  const token = pick("token", "QENEX_EVE_ACP_TOKEN")?.trim()
  if (token === undefined || token === "") {
    throw new Error("Set the endpoint token with --token or QENEX_EVE_ACP_TOKEN before serving.")
  }

  const endpoint: EndpointSettings = {
    host: pick("host", "QENEX_EVE_ACP_HOST")?.trim() || "127.0.0.1",
    port: portOption(pick("port", "QENEX_EVE_ACP_PORT")),
    token,
    allowedHosts: (pick("hosts", "QENEX_EVE_ACP_HOSTS") ?? "")
      .split(",")
      .map((host) => host.trim())
      .filter((host) => host !== ""),
    maxConnections: numberOption(pick("max-connections", "QENEX_EVE_ACP_MAX_CONNECTIONS"), DEFAULT_MAX_CONNECTIONS, 1),
    idleTimeoutMs: numberOption(
      pick("idle-timeout-ms", "QENEX_EVE_ACP_IDLE_TIMEOUT_MS"),
      DEFAULT_ENDPOINT_IDLE_TIMEOUT_MS,
    ),
  }

  return { kind: "serve", eve, endpoint }
}

function emptyToUndefined(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value
}

function numberOption(value: string | undefined, fallback: number, minimum = 0): number {
  if (value === undefined || value.trim() === "") return fallback
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new Error(`Expected an integer of at least ${minimum}, got "${value}"`)
  }
  return parsed
}

function portOption(value: string | undefined): number {
  const port = numberOption(value, DEFAULT_PORT)
  if (port > 65_535) throw new Error(`Expected a port between 0 and 65535, got ${port}`)
  return port
}

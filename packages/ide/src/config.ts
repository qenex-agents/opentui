import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

import type { AcpMcpServer } from "./acp/protocol.js"

/** One language server. The IDE starts it on demand for the languages it handles. */
export interface LspServerConfig {
  readonly command: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  /** Language IDs this server handles. Defaults to the server's name. */
  readonly languages?: readonly string[]
  /** Start the server only when one of these files or directories exists in the workspace root. */
  readonly rootMarkers?: readonly string[]
  readonly initializationOptions?: unknown
  readonly settings?: unknown
  /** Set to false to keep a built-in server from starting. */
  readonly enabled?: boolean
}

/** One ACP agent, started as a child process that speaks ACP over stdio. */
export interface AcpAgentConfig {
  readonly command: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly label?: string
  readonly enabled?: boolean
}

/** A QENEX agent, reached over its HTTP API. */
export interface QenexConfig {
  /** Base URL of the agent, for example `http://127.0.0.1:3001`. */
  readonly url: string
  /** HTTP Basic credentials. Prefer `${env:QENEX_USER}` and `${env:QENEX_PASSWORD}` in the file. */
  readonly username?: string
  readonly password?: string
  /** Bearer token, for deployments that accept one instead of Basic credentials. */
  readonly token?: string
  readonly label?: string
  readonly enabled?: boolean
}

/**
 * An MCP server the IDE gives every ACP agent. A stdio server names a command; an HTTP or
 * SSE server names a URL. An entry with `enabled: false` is kept but not given to an agent.
 */
export interface McpServerConfig {
  readonly type?: "stdio" | "http" | "sse"
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly enabled?: boolean
}

export interface IdeConfig {
  readonly lsp?: { readonly servers?: Readonly<Record<string, LspServerConfig>> }
  readonly agents?: Readonly<Record<string, AcpAgentConfig>>
  readonly qenex?: QenexConfig
  readonly mcpServers?: Readonly<Record<string, McpServerConfig>>
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ConfigError"
  }
}

export const PROJECT_CONFIG_NAMES = [".qenex-ide.json", "qenex-ide.json"] as const

/** Where the user-level config lives: `$QENEX_IDE_CONFIG`, else the platform config directory. */
export function userConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.QENEX_IDE_CONFIG) return env.QENEX_IDE_CONFIG
  if (process.platform === "win32") {
    const appData = env.APPDATA ?? join(homedir(), "AppData", "Roaming")
    return join(appData, "qenex-ide", "config.json")
  }
  const xdg = env.XDG_CONFIG_HOME ?? join(homedir(), ".config")
  return join(xdg, "qenex-ide", "config.json")
}

export function projectConfigPath(workspaceRoot: string): string | null {
  for (const name of PROJECT_CONFIG_NAMES) {
    const candidate = join(workspaceRoot, name)
    if (existsSync(candidate)) return candidate
  }
  return null
}

/** Expands `${env:NAME}` in a config string. An unset variable expands to an empty string. */
export function expandEnv(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => env[name] ?? "")
}

function fail(source: string, path: string, expected: string): never {
  throw new ConfigError(`${source}: ${path} must be ${expected}`)
}

function readString(source: string, path: string, value: unknown): string {
  if (typeof value !== "string") fail(source, path, "a string")
  return expandEnv(value)
}

function readOptionalString(source: string, path: string, value: unknown): string | undefined {
  return value === undefined ? undefined : readString(source, path, value)
}

function readStringArray(source: string, path: string, value: unknown): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    fail(source, path, "an array of strings")
  }
  return (value as string[]).map((entry, index) => readString(source, `${path}[${index}]`, entry))
}

function readStringMap(source: string, path: string, value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(source, path, "an object of strings")
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, readString(source, `${path}.${key}`, entry)]),
  )
}

function readOptionalBoolean(source: string, path: string, value: unknown): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "boolean") fail(source, path, "a boolean")
  return value
}

function readObject(source: string, path: string, value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(source, path, "an object")
  return value as Record<string, unknown>
}

function parseLspServer(source: string, path: string, value: unknown): LspServerConfig {
  const raw = readObject(source, path, value)
  return {
    command: readString(source, `${path}.command`, raw.command),
    args: raw.args === undefined ? undefined : readStringArray(source, `${path}.args`, raw.args),
    env: raw.env === undefined ? undefined : readStringMap(source, `${path}.env`, raw.env),
    languages: raw.languages === undefined ? undefined : readStringArray(source, `${path}.languages`, raw.languages),
    rootMarkers:
      raw.rootMarkers === undefined ? undefined : readStringArray(source, `${path}.rootMarkers`, raw.rootMarkers),
    initializationOptions: raw.initializationOptions,
    settings: raw.settings,
    enabled: readOptionalBoolean(source, `${path}.enabled`, raw.enabled),
  }
}

function parseAcpAgent(source: string, path: string, value: unknown): AcpAgentConfig {
  const raw = readObject(source, path, value)
  return {
    command: readString(source, `${path}.command`, raw.command),
    args: raw.args === undefined ? undefined : readStringArray(source, `${path}.args`, raw.args),
    env: raw.env === undefined ? undefined : readStringMap(source, `${path}.env`, raw.env),
    label: readOptionalString(source, `${path}.label`, raw.label),
    enabled: readOptionalBoolean(source, `${path}.enabled`, raw.enabled),
  }
}

function parseQenex(source: string, path: string, value: unknown): QenexConfig {
  const raw = readObject(source, path, value)
  return {
    url: readString(source, `${path}.url`, raw.url),
    username: readOptionalString(source, `${path}.username`, raw.username),
    password: readOptionalString(source, `${path}.password`, raw.password),
    token: readOptionalString(source, `${path}.token`, raw.token),
    label: readOptionalString(source, `${path}.label`, raw.label),
    enabled: readOptionalBoolean(source, `${path}.enabled`, raw.enabled),
  }
}

function parseMcpServer(source: string, path: string, value: unknown): McpServerConfig {
  const raw = readObject(source, path, value)
  const type = raw.type === undefined ? "stdio" : readString(source, `${path}.type`, raw.type)
  if (type !== "stdio" && type !== "http" && type !== "sse") {
    fail(source, `${path}.type`, "one of stdio, http or sse")
  }
  const enabled = readOptionalBoolean(source, `${path}.enabled`, raw.enabled)
  if (type === "stdio") {
    return {
      type,
      command: readString(source, `${path}.command`, raw.command),
      args: raw.args === undefined ? undefined : readStringArray(source, `${path}.args`, raw.args),
      env: raw.env === undefined ? undefined : readStringMap(source, `${path}.env`, raw.env),
      enabled,
    }
  }
  return {
    type,
    url: readString(source, `${path}.url`, raw.url),
    headers: raw.headers === undefined ? undefined : readStringMap(source, `${path}.headers`, raw.headers),
    enabled,
  }
}

function parseServers<T>(
  source: string,
  path: string,
  value: unknown,
  parse: (source: string, path: string, value: unknown) => T,
): Record<string, T> {
  const raw = readObject(source, path, value)
  return Object.fromEntries(Object.entries(raw).map(([name, entry]) => [name, parse(source, `${path}.${name}`, entry)]))
}

/** Parses and validates one config file. `source` names the file in error messages. */
export function parseIdeConfig(text: string, source: string): IdeConfig {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new ConfigError(`${source}: not valid JSON (${error instanceof Error ? error.message : String(error)})`)
  }
  const raw = readObject(source, "config", parsed)
  const config: IdeConfig = {
    lsp:
      raw.lsp === undefined
        ? undefined
        : {
            servers:
              readObject(source, "lsp", raw.lsp).servers === undefined
                ? undefined
                : parseServers(source, "lsp.servers", readObject(source, "lsp", raw.lsp).servers, parseLspServer),
          },
    agents: raw.agents === undefined ? undefined : parseServers(source, "agents", raw.agents, parseAcpAgent),
    qenex: raw.qenex === undefined ? undefined : parseQenex(source, "qenex", raw.qenex),
    mcpServers:
      raw.mcpServers === undefined ? undefined : parseServers(source, "mcpServers", raw.mcpServers, parseMcpServer),
  }
  return config
}

/** Reads and validates one config file. */
export function readIdeConfig(path: string): IdeConfig {
  return parseIdeConfig(readFileSync(path, "utf8"), path)
}

/** The project config overrides the user config entry by entry; a disabled entry stays in the result. */
export function mergeIdeConfig(base: IdeConfig, override: IdeConfig): IdeConfig {
  return {
    lsp: { servers: { ...base.lsp?.servers, ...override.lsp?.servers } },
    agents: { ...base.agents, ...override.agents },
    qenex: override.qenex ?? base.qenex,
    mcpServers: { ...base.mcpServers, ...override.mcpServers },
  }
}

/** The MCP servers to give an ACP agent: the enabled config entries in the protocol's shape. */
export function toAcpMcpServers(servers: IdeConfig["mcpServers"]): AcpMcpServer[] {
  const result: AcpMcpServer[] = []
  for (const [name, server] of Object.entries(servers ?? {})) {
    if (server.enabled === false) continue
    if (server.type === "http" || server.type === "sse") {
      if (server.url === undefined) continue
      result.push({ type: server.type, name, url: server.url, headers: pairs(server.headers) })
      continue
    }
    if (server.command === undefined) continue
    result.push({ name, command: server.command, args: server.args ?? [], env: pairs(server.env) })
  }
  return result
}

function pairs(values: Readonly<Record<string, string>> | undefined): { name: string; value: string }[] {
  return Object.entries(values ?? {}).map(([name, value]) => ({ name, value }))
}

/** Loads the user config and the project config, if they exist. */
export function loadIdeConfig(workspaceRoot: string, env: NodeJS.ProcessEnv = process.env): IdeConfig {
  const userPath = userConfigPath(env)
  const projectPath = projectConfigPath(resolve(workspaceRoot))
  const user = existsSync(userPath) ? readIdeConfig(userPath) : {}
  const project = projectPath ? readIdeConfig(projectPath) : {}
  return mergeIdeConfig(user, project)
}

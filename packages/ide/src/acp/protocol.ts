/**
 * The Agent Client Protocol (ACP) messages this IDE sends and the shapes it reads back.
 *
 * ACP is JSON-RPC 2.0 over stdio: the client starts the agent as a child process and the
 * two exchange one JSON value per line. The agent answers `initialize`, `session/new` and
 * `session/prompt`, and asks the client for files and for permission. What the agent sends
 * arrives as `unknown` and is narrowed where it is used, so an agent that sends newer
 * fields or update kinds still works.
 */

/** The ACP version this client speaks. An agent that answers with another version is refused. */
export const ACP_PROTOCOL_VERSION = 1

/** Error codes ACP adds to the JSON-RPC set. */
export const AcpErrorCodes = {
  /** The request needs authentication first. */
  AuthRequired: -32000,
  /** A referenced session or file does not exist. */
  ResourceNotFound: -32002,
  /** The request was cancelled. */
  RequestCancelled: -32800,
} as const

/** Why the agent ended a turn. */
export type AcpStopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled"

/** What the client offers an agent. The IDE runs no terminals for agents, so it offers none. */
export interface AcpClientCapabilities {
  readonly fs: { readonly readTextFile: true; readonly writeTextFile: true }
}

export interface AcpInitializeParams {
  readonly protocolVersion: number
  readonly clientCapabilities: AcpClientCapabilities
  readonly clientInfo: { readonly name: string; readonly title?: string; readonly version: string }
}

export interface AcpAgentInfo {
  readonly name: string
  readonly title?: string
  readonly version?: string
}

export interface AcpAuthMethod {
  readonly id: string
  readonly name: string
  readonly description?: string
}

export interface AcpInitializeResult {
  readonly protocolVersion: number
  readonly agentInfo?: AcpAgentInfo
  readonly authMethods?: readonly AcpAuthMethod[]
}

export interface AcpNewSessionParams {
  readonly cwd: string
  readonly mcpServers: readonly unknown[]
}

export interface AcpPromptParams {
  readonly sessionId: string
  readonly prompt: readonly { readonly type: "text"; readonly text: string }[]
}

/** The answer to `session/request_permission`. */
export type AcpPermissionOutcome =
  | { readonly outcome: { readonly outcome: "selected"; readonly optionId: string } }
  | { readonly outcome: { readonly outcome: "cancelled" } }

/** A slash command the agent announced. */
export interface AcpCommand {
  readonly name: string
  readonly description: string
  /** Placeholder text for the command's argument, when it takes one. */
  readonly hint?: string
}

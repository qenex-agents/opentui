import { describe, expect, test } from "bun:test"

import { mergeIdeConfig, parseIdeConfig, toAcpMcpServers } from "./config.js"

describe("MCP server config", () => {
  test("gives a stdio server its command, arguments and environment", () => {
    const config = parseIdeConfig(
      JSON.stringify({
        mcpServers: {
          openbot: { command: "npx", args: ["-y", "openbot-mcp"], env: { TOKEN: "secret" } },
        },
      }),
      "test",
    )

    expect(toAcpMcpServers(config.mcpServers)).toEqual([
      { name: "openbot", command: "npx", args: ["-y", "openbot-mcp"], env: [{ name: "TOKEN", value: "secret" }] },
    ])
  })

  test("gives an HTTP server its URL and headers, and skips a disabled server", () => {
    const config = parseIdeConfig(
      JSON.stringify({
        mcpServers: {
          remote: { type: "http", url: "https://mcp.example/eve", headers: { Authorization: "Bearer k" } },
          unused: { command: "never", enabled: false },
        },
      }),
      "test",
    )

    expect(toAcpMcpServers(config.mcpServers)).toEqual([
      {
        type: "http",
        name: "remote",
        url: "https://mcp.example/eve",
        headers: [{ name: "Authorization", value: "Bearer k" }],
      },
    ])
  })

  test("lets the project config replace one server and rejects an unknown transport", () => {
    const base = parseIdeConfig(JSON.stringify({ mcpServers: { a: { command: "a" }, b: { command: "b" } } }), "user")
    const override = parseIdeConfig(JSON.stringify({ mcpServers: { b: { command: "b2", enabled: false } } }), "project")

    expect(mergeIdeConfig(base, override).mcpServers).toMatchObject({
      a: { command: "a" },
      b: { command: "b2", enabled: false },
    })
    expect(() =>
      parseIdeConfig(JSON.stringify({ mcpServers: { x: { type: "ws", url: "wss://example" } } }), "test"),
    ).toThrow("test: mcpServers.x.type must be one of stdio, http or sse")
    expect(() => parseIdeConfig(JSON.stringify({ mcpServers: { x: { args: [] } } }), "test")).toThrow(
      "test: mcpServers.x.command must be a string",
    )
  })
})

import { String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { claudeCodeCommand, cursorInstallUrl, mcpClientConfig, vscodeInstallUrl } from "./mcp-client-config"

const endpoint = "https://api.maple.dev/mcp"

describe("mcpClientConfig", () => {
	it("gives each client the URL under the key it reads", () => {
		expect(JSON.parse(mcpClientConfig("claude-code", endpoint)).mcpServers.maple).toEqual({
			type: "http",
			url: endpoint,
		})
		expect(JSON.parse(mcpClientConfig("cursor", endpoint)).mcpServers.maple).toEqual({ url: endpoint })
		expect(JSON.parse(mcpClientConfig("vscode", endpoint)).servers.maple).toEqual({
			type: "http",
			url: endpoint,
		})
		expect(JSON.parse(mcpClientConfig("windsurf", endpoint)).mcpServers.maple).toEqual({
			serverUrl: endpoint,
		})
	})

	it("adds a bearer header only when an MCP key exists", () => {
		const withKey = JSON.parse(mcpClientConfig("windsurf", endpoint, "maple_ak_secret"))
		expect(withKey.mcpServers.maple.headers).toEqual({ Authorization: "Bearer maple_ak_secret" })
		const vscodeWithKey = JSON.parse(mcpClientConfig("vscode", endpoint, "maple_ak_secret"))
		expect(vscodeWithKey.servers.maple.headers).toEqual({ Authorization: "Bearer maple_ak_secret" })
		expect(JSON.parse(mcpClientConfig("other", endpoint)).mcpServers.maple.headers).toBeUndefined()
	})
})

describe("claudeCodeCommand", () => {
	it("adds the header flag only for a key", () => {
		expect(claudeCodeCommand(endpoint)).toBe(`claude mcp add --transport http maple ${endpoint}`)
		expect(claudeCodeCommand(endpoint, "k")).toContain('--header "Authorization: Bearer k"')
	})
})

describe("install deep links", () => {
	it("cursorInstallUrl includes Authorization header only when an MCP key is provided", () => {
		const decodeCursor = (url: string) => {
			const encoded = Str.split("config=")(url)[1] ?? ""
			return JSON.parse(atob(decodeURIComponent(encoded)))
		}
		expect(decodeCursor(cursorInstallUrl(endpoint))).toEqual({ url: endpoint })
		expect(decodeCursor(cursorInstallUrl(endpoint, "maple_ak_secret"))).toEqual({
			url: endpoint,
			headers: { Authorization: "Bearer maple_ak_secret" },
		})
	})

	it("vscodeInstallUrl includes Authorization header only when an MCP key is provided", () => {
		const decodeVscode = (url: string) => JSON.parse(decodeURIComponent(Str.split("?")(url)[1] ?? ""))
		expect(decodeVscode(vscodeInstallUrl(endpoint))).toEqual({
			name: "maple",
			type: "http",
			url: endpoint,
		})
		expect(decodeVscode(vscodeInstallUrl(endpoint, "maple_ak_secret"))).toEqual({
			name: "maple",
			type: "http",
			url: endpoint,
			headers: { Authorization: "Bearer maple_ak_secret" },
		})
	})
})

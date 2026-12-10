import { describe, expect, it } from "vitest"
import { mcpClientOf } from "./mcp-clients"

describe("mcpClientOf", () => {
	it("groups every version of a client into one family", () => {
		expect(mcpClientOf("claude-code/2.1.314 (sdk-ts, agent-sdk/0.3.280)")).toEqual({
			name: "Claude Code",
			kind: "agent",
		})
		expect(mcpClientOf("claude-code/2.1.316 (cli)")).toEqual(mcpClientOf("claude-code/2.1.299 (sdk-cli)"))
	})

	it("tells agents from scripts and the org's own callers", () => {
		expect(mcpClientOf("openai-mcp/1.0.0 (Codex)").kind).toBe("agent")
		expect(mcpClientOf("curl/8.18.0")).toEqual({ name: "curl", kind: "script" })
		expect(mcpClientOf("undici").name).toBe("Node (undici)")
		expect(mcpClientOf("executor").kind).toBe("internal")
	})

	it("names an unrecognised client by its product token", () => {
		expect(mcpClientOf("estate-mcp/3.1 (linux)")).toEqual({ name: "estate-mcp", kind: "unknown" })
	})

	it("files a call without a product token under unknown", () => {
		expect(mcpClientOf("")).toEqual({ name: "unknown", kind: "unknown" })
		expect(mcpClientOf("  ")).toEqual({ name: "unknown", kind: "unknown" })
		expect(mcpClientOf(" curl/8.0").name).toBe("unknown")
	})

	it("prefers vercel.rpc.client.name when present, even when raw User-Agent is stripped", () => {
		expect(mcpClientOf("", "claude")).toEqual({ name: "Claude", kind: "agent" })
		expect(mcpClientOf("", "ai-sdk")).toEqual({ name: "AI SDK", kind: "script" })
		expect(mcpClientOf("", "Cursor")).toEqual({ name: "Cursor", kind: "agent" })
		expect(mcpClientOf("curl/8.0", "opencode")).toEqual({ name: "OpenCode", kind: "agent" })
		expect(mcpClientOf("", "custom-client")).toEqual({ name: "custom-client", kind: "unknown" })
	})
})

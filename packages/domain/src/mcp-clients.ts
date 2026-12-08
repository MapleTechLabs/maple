import { Array as Arr, Option, String as Str } from "effect"
// Who called an MCP server, from `vercel.rpc.client.name` (when a handler such as Vercel's
// `mcp-handler` sets a bounded label and strips raw `User-Agent`) or `user_agent.original`
// (the OTel MCP spec has no per-call client attribute; `clientInfo` rides on `initialize` only).
// Families group versions, so `claude-code/2.1.314 (...)` is "Claude Code". The warehouse
// classifies with the same lists (`ch/queries/mcp.ts`).

export const MCP_CLIENT_KINDS = ["agent", "script", "internal", "unknown"] as const
export type McpClientKind = (typeof MCP_CLIENT_KINDS)[number]

export type McpClient = Readonly<{ name: string; kind: McpClientKind }>

/** Bounded client labels from `vercel.rpc.client.name`, matched case-insensitively. */
export const KNOWN_MCP_RPC_CLIENTS: ReadonlyArray<Readonly<{ value: string } & McpClient>> = [
	{ value: "claude-code", name: "Claude Code", kind: "agent" },
	{ value: "claude", name: "Claude", kind: "agent" },
	{ value: "cursor", name: "Cursor", kind: "agent" },
	{ value: "codex", name: "Codex", kind: "agent" },
	{ value: "opencode", name: "OpenCode", kind: "agent" },
	{ value: "windsurf", name: "Windsurf", kind: "agent" },
	{ value: "vscode", name: "VS Code", kind: "agent" },
	{ value: "omp", name: "omp", kind: "agent" },
	{ value: "chatgpt", name: "ChatGPT", kind: "agent" },
	{ value: "ai-sdk", name: "AI SDK", kind: "script" },
	{ value: "curl", name: "curl", kind: "script" },
	{ value: "bun", name: "Bun", kind: "script" },
	{ value: "node", name: "Node", kind: "script" },
	{ value: "python", name: "Python", kind: "script" },
	{ value: "go", name: "Go", kind: "script" },
	{ value: "other", name: "other", kind: "unknown" },
]

/** Ordered, first match wins: a lower-case prefix of the user agent. */
export const KNOWN_MCP_CLIENTS: ReadonlyArray<Readonly<{ prefix: string } & McpClient>> = [
	{ prefix: "claude-code/", name: "Claude Code", kind: "agent" },
	{ prefix: "claude-user", name: "Claude", kind: "agent" },
	{ prefix: "openai-mcp/", name: "Codex", kind: "agent" },
	{ prefix: "cursor/", name: "Cursor", kind: "agent" },
	{ prefix: "opencode/", name: "OpenCode", kind: "agent" },
	{ prefix: "windsurf/", name: "Windsurf", kind: "agent" },
	{ prefix: "vscode/", name: "VS Code", kind: "agent" },
	{ prefix: "omp/", name: "omp", kind: "agent" },
	{ prefix: "ai-sdk/", name: "AI SDK", kind: "script" },
	{ prefix: "curl/", name: "curl", kind: "script" },
	{ prefix: "bun/", name: "Bun", kind: "script" },
	{ prefix: "undici", name: "Node (undici)", kind: "script" },
	{ prefix: "node", name: "Node", kind: "script" },
	{ prefix: "python-httpx/", name: "Python (httpx)", kind: "script" },
	{ prefix: "python-requests/", name: "Python (requests)", kind: "script" },
	{ prefix: "aiohttp/", name: "Python (aiohttp)", kind: "script" },
	{ prefix: "go-http-client/", name: "Go", kind: "script" },
	// Maple's own callers of its MCP server.
	{ prefix: "executor", name: "executor", kind: "internal" },
	{ prefix: "estate-console/", name: "estate-console", kind: "internal" },
	{ prefix: "preview-verifier/", name: "preview-verifier", kind: "internal" },
]

export const UNKNOWN_MCP_CLIENT = "unknown"

/** An unrecognised `product/version` is named by its product token. */
export const MCP_CLIENT_TOKEN_PATTERN = "^[^/ ]+"

/** Reads `vercel.rpc.client.name` first when present, else `user_agent.original`, matching SQL. */
export const mcpClientOf = (userAgent: string, rpcClientName = ""): McpClient => {
	if (rpcClientName !== "") {
		const lowerRpc = Str.toLowerCase(rpcClientName)
		const knownRpc = Arr.findFirst(KNOWN_MCP_RPC_CLIENTS, (client) => client.value === lowerRpc)
		if (Option.isSome(knownRpc)) return { name: knownRpc.value.name, kind: knownRpc.value.kind }
		return { name: rpcClientName, kind: "unknown" }
	}
	const lower = Str.toLowerCase(userAgent)
	const known = Arr.findFirst(KNOWN_MCP_CLIENTS, (client) => Str.startsWith(client.prefix)(lower))
	if (Option.isSome(known)) return { name: known.value.name, kind: known.value.kind }
	return {
		name: new RegExp(MCP_CLIENT_TOKEN_PATTERN).exec(userAgent)?.[0] ?? UNKNOWN_MCP_CLIENT,
		kind: "unknown",
	}
}

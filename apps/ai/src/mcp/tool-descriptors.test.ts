import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { INTERNAL_TOOL_DESCRIPTORS } from "./internal-tool-descriptors.generated"
import { listInternalLlmTools, listMcpTools } from "./tool-descriptors-render"
import { MCP_TOOL_DESCRIPTORS } from "./tool-descriptors.generated"

describe("MCP_TOOL_DESCRIPTORS", () => {
	// The MCP server lists these instead of building the catalog, so they must be what the
	// registry would list today: an Effect upgrade that moves a JSON Schema fails here.
	it.effect("is the tools/list the registry generates, byte for byte", () =>
		Effect.gen(function* () {
			const generated = yield* listMcpTools
			expect(
				JSON.stringify(MCP_TOOL_DESCRIPTORS),
				"Stale descriptors: run `bun run --cwd apps/ai mcp:tools`",
			).toBe(JSON.stringify(generated))
		}),
	)

	it.effect("INTERNAL_TOOL_DESCRIPTORS matches the non-public registry tools, byte for byte", () =>
		Effect.gen(function* () {
			const generated = yield* listInternalLlmTools
			expect(
				JSON.stringify(INTERNAL_TOOL_DESCRIPTORS),
				"Stale internal descriptors: run `bun run --cwd apps/ai mcp:tools`",
			).toBe(JSON.stringify(generated))
		}),
	)
})

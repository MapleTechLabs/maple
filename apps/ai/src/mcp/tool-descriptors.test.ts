import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { INTERNAL_TOOL_DESCRIPTORS } from "./internal-tool-descriptors.generated"
import { listInternalLlmTools, listMcpTools } from "./tool-descriptors-render"
import { MCP_TOOL_DESCRIPTORS } from "./tool-descriptors.generated"

it.effect("MCP_TOOL_DESCRIPTORS", () =>
	Effect.gen(function* () {
		// The MCP server lists these instead of building the catalog, so they must be what the
		// registry would list today: an Effect upgrade that moves a JSON Schema fails here.
		{
			// is the tools/list the registry generates, byte for byte
			const generated = yield* listMcpTools
			expect(
				JSON.stringify(MCP_TOOL_DESCRIPTORS),
				"Stale descriptors: run `bun run --cwd apps/ai mcp:tools`",
			).toBe(JSON.stringify(generated))
		}
		{
			// INTERNAL_TOOL_DESCRIPTORS matches the non-public registry tools, byte for byte
			const generated = yield* listInternalLlmTools
			expect(
				JSON.stringify(INTERNAL_TOOL_DESCRIPTORS),
				"Stale internal descriptors: run `bun run --cwd apps/ai mcp:tools`",
			).toBe(JSON.stringify(generated))
		}
	}),
)

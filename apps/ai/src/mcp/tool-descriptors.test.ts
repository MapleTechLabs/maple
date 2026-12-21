import { expect, it } from "@effect/vitest"
import { Array as Arr, Effect } from "effect"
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
		{
			// run_sql and search_logs note the ~30s ingest-to-warehouse visibility lag
			const byName = new Map(Arr.map(MCP_TOOL_DESCRIPTORS, (tool) => [tool.name, tool] as const))
			expect(byName.get("run_sql")?.description).toContain("~30s")
			expect(byName.get("search_logs")?.description).toContain("~30s")
			const uptimeProps = byName.get("manage_uptime_monitor")?.inputSchema.properties as
				| Record<string, { readonly description?: string }>
				| undefined
			expect(uptimeProps?.destination_ids?.description).toContain("inbox incidents")
		}
	}),
)

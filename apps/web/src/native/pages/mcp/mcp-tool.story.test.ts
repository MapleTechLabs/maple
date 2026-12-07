// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import { Array as Arr, Effect, Option, String as Str, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import type { McpServersSearch } from "../../../route/search"
import { Navigate } from "../../app-requests"
import { MCP_NOW, MCP_WINDOW, TOOL } from "./fixture-data"
import { mcpFixtureContext } from "./fixtures"
import { McpToolMessage, McpToolPageNoDeps } from "./McpToolPage"

type Search = typeof McpServersSearch.Type
type Steps = Story.Steps<typeof McpToolPageNoDeps>

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const toolPage = (search: Search) =>
	Effect.gen(function* () {
		const s = yield* Story.make(McpToolPageNoDeps, {
			service: "maple-ai",
			tool: "run_sql",
			search,
			...mcpFixtureContext("org_story"),
		})
		s.loaded("window", { window: MCP_WINDOW, nowMs: MCP_NOW })
		s.loaded("tool", TOOL)
		s.keepPending("chartRuntime").keepPending("themeColors")
		return s
	})

const navigated = (s: Steps): string | undefined => {
	const args = Option.getOrUndefined(Arr.findFirst(s.pending, (run) => run.command.name === Navigate.key))
		?.command.args
	if (args === undefined) return undefined
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null && "url" in args
		? decodeURIComponent(String(args.url))
		: undefined
}

describe("the tool page", () => {
	it("a call row opens its trace", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* toolPage({})
					s.send(McpToolMessage.ClickedOpenTrace({ traceId: "abc123" }))
					assert.strictEqual(navigated(s), "/traces/abc123")
				}),
			),
		).resolves.toBeUndefined())

	it("an error group row opens /traces pre-filtered to this tool and error.type", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* toolPage({ timePreset: "1w" })
					s.send(McpToolMessage.ClickedOpenErrorGroup({ errorType: "rate_limited" }))
					const url = navigated(s) ?? ""
					assert.isTrue(Str.startsWith("/traces?")(url))
					assert.include(url, 'services=["maple-ai"]')
					assert.include(url, "rootOnly=false")
					assert.include(url, "timePreset=1w")
					assert.include(url, '"key":"gen_ai.tool.name","value":"run_sql"')
					assert.include(url, '"key":"error.type","value":"rate_limited"')
				}),
			),
		).resolves.toBeUndefined())

	it("the Calls toggle writes the list, the slowest by default; the pressed one stays put", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* toolPage({ timePreset: "1w" })
					s.send(McpToolMessage.ClickedCalls({ value: "slowest", index: 0 }))
					assert.isUndefined(navigated(s))
					s.send(McpToolMessage.ClickedCalls({ value: "failed", index: 1 }))
					assert.strictEqual(
						navigated(s),
						"/mcp-servers/maple-ai/tools/run_sql?timePreset=1w&calls=failed",
					)
					const failed = yield* toolPage({ calls: "failed" })
					failed.send(McpToolMessage.ClickedCalls({ value: "slowest", index: 0 }))
					assert.strictEqual(navigated(failed), "/mcp-servers/maple-ai/tools/run_sql")
				}),
			),
		).resolves.toBeUndefined())

	it("keeps the client filter and failing-only in the URL", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* toolPage({ client: "curl" })
					s.send(McpToolMessage.ToggledFailingOnly())
					assert.strictEqual(
						navigated(s),
						"/mcp-servers/maple-ai/tools/run_sql?client=curl&failing=true",
					)
					s.send(McpToolMessage.PickedClient({ value: undefined }))
					assert.strictEqual(navigated(s), "/mcp-servers/maple-ai/tools/run_sql")
				}),
			),
		).resolves.toBeUndefined())
})

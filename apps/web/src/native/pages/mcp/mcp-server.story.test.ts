// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import type { McpServersSearch } from "../../../route/search"
import { Navigate } from "../../app-requests"
import { MCP_NOW, MCP_WINDOW, OVERVIEW } from "./fixture-data"
import { mcpFixtureContext } from "./fixtures"
import { DebounceMcpServerSearch, McpServerMessage, McpServerPageNoDeps } from "./McpServerPage"

type Search = typeof McpServersSearch.Type
type Steps = Story.Steps<typeof McpServerPageNoDeps>

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

/** `service`'s page entered on `search`, its window resolved and its overview in. */
const serverPage = (search: Search, service = "maple-ai") =>
	Effect.gen(function* () {
		const s = yield* Story.make(McpServerPageNoDeps, {
			service,
			search,
			...mcpFixtureContext("org_story"),
		})
		s.loaded("window", { window: MCP_WINDOW, nowMs: MCP_NOW })
		s.loaded("overview", OVERVIEW)
		s.keepPending("chartRuntime").keepPending("themeColors")
		return s
	})

/** The pending navigation's URL, resolved; `undefined` when the step stayed put. */
const navigated = (s: Steps): string | undefined => {
	const args = Option.getOrUndefined(Arr.findFirst(s.pending, (run) => run.command.name === Navigate.key))
		?.command.args
	if (args === undefined) return undefined
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null && "url" in args
		? decodeURIComponent(String(args.url))
		: undefined
}

const debounced = (s: Steps, version: number) =>
	s.resolve(DebounceMcpServerSearch, McpServerMessage.CompletedSearchDebounce({ version }))

describe("the server page keeps its filters in the URL", () => {
	it("toggles failing-only in the URL and back out", () =>
		expect(
			story(
				Effect.gen(function* () {
					const on = yield* serverPage({ client: "curl" })
					on.send(McpServerMessage.ToggledFailingOnly())
					assert.strictEqual(navigated(on), "/mcp-servers/maple-ai?client=curl&failing=true")
					const off = yield* serverPage({ failing: true })
					off.send(McpServerMessage.ToggledFailingOnly())
					assert.strictEqual(navigated(off), "/mcp-servers/maple-ai")
				}),
			),
		).resolves.toBeUndefined())

	it("opens a tool with the client filter and time range, dropping the tool search", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* serverPage({
						client: "Claude Code",
						q: "sql",
						timePreset: "1w",
						metric: "duration",
					})
					s.send(McpServerMessage.ClickedOpenTool({ tool: "run_sql" }))
					assert.strictEqual(
						navigated(s),
						"/mcp-servers/maple-ai/tools/run_sql?timePreset=1w&client=Claude+Code",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("a new percentile draws the duration chart; the pressed one stays put", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* serverPage({})
					s.send(McpServerMessage.ClickedPercentile({ value: "p90", index: 1 }))
					assert.isUndefined(navigated(s))
					s.send(McpServerMessage.ClickedPercentile({ value: "p95", index: 2 }))
					assert.strictEqual(navigated(s), "/mcp-servers/maple-ai?metric=duration&percentile=p95")
				}),
			),
		).resolves.toBeUndefined())

	it("the facets write the client and kind; an unknown kind is dropped", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* serverPage({})
					s.send(McpServerMessage.PickedClient({ value: "curl" }))
					assert.strictEqual(navigated(s), "/mcp-servers/maple-ai?client=curl")
					s.send(McpServerMessage.PickedKind({ value: "agent" }))
					assert.strictEqual(navigated(s), "/mcp-servers/maple-ai?kind=agent")
					s.send(McpServerMessage.PickedKind({ value: "robot" }))
					assert.strictEqual(navigated(s), "/mcp-servers/maple-ai")
				}),
			),
		).resolves.toBeUndefined())

	it("the calls metric is the default and leaves the URL", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* serverPage({ metric: "clients" })
					s.send(McpServerMessage.ClickedMetric({ metric: "calls" }))
					assert.strictEqual(navigated(s), "/mcp-servers/maple-ai")
				}),
			),
		).resolves.toBeUndefined())

	it("opens pre-filtered traces when clicking an error or method row", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* serverPage({ timePreset: "24h" })
					s.send(
						McpServerMessage.ClickedOpenTraces({
							href: "/traces?services=maple-ai&rootOnly=false&timePreset=24h",
						}),
					)
					assert.strictEqual(
						navigated(s),
						"/traces?services=maple-ai&rootOnly=false&timePreset=24h",
					)
				}),
			),
		).resolves.toBeUndefined())
})

describe("the tool search", () => {
	it("debounces what is typed into the URL, trimmed", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* serverPage({})
					s.send(McpServerMessage.ChangedSearchInput({ value: " sql " }))
					debounced(s, 1)
					assert.strictEqual(navigated(s), "/mcp-servers/maple-ai?q=sql")
				}),
			),
		).resolves.toBeUndefined())

	it("ignores a debounce overtaken by more typing", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* serverPage({})
					s.send(McpServerMessage.ChangedSearchInput({ value: "s" })).keepPending(
						DebounceMcpServerSearch,
					)
					s.send(McpServerMessage.ChangedSearchInput({ value: "sq" }))
					s.resolve(
						DebounceMcpServerSearch,
						McpServerMessage.CompletedSearchDebounce({ version: 1 }),
					)
					assert.isUndefined(navigated(s))
					debounced(s, 2)
					assert.strictEqual(navigated(s), "/mcp-servers/maple-ai?q=sq")
				}),
			),
		).resolves.toBeUndefined())

	it("drops a search still being typed when another server opens", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* serverPage({})
					s.send(McpServerMessage.ChangedSearchInput({ value: "run" })).keepPending(
						DebounceMcpServerSearch,
					)
					s.send(McpServerMessage.ReadRoute({ key: "docs-mcp\u0000", q: "" }))
					assert.strictEqual(s.model.searchInput, "")
					debounced(s, 1)
					assert.isUndefined(navigated(s))
				}),
			),
		).resolves.toBeUndefined())
})

describe("the quiet window", () => {
	it("widens a day to a week, and stops at three months", () =>
		expect(
			story(
				Effect.gen(function* () {
					const day = yield* serverPage({})
					day.send(McpServerMessage.ClickedWiden())
					assert.strictEqual(navigated(day), "/mcp-servers/maple-ai?timePreset=1w")
					const widest = yield* serverPage({ timePreset: "3mo" })
					widest.send(McpServerMessage.ClickedWiden())
					assert.isUndefined(navigated(widest))
				}),
			),
		).resolves.toBeUndefined())
})

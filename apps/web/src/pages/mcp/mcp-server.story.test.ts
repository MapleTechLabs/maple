import { Component } from "effect/ui"
import { HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import type { McpServersSearch } from "../../route/search"
import { MirrorTooltipBody, MountChart } from "@maple/views/kit/charts/ChartMounts"
import { MountSparkline } from "@maple/views/kit/charts/Sparkline"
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
	it("links each tool to its page and each method to its traces, in the page's window", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(McpServerPageNoDeps, {
						service: "maple-ai",
						search: { timePreset: "1w", q: "trace" },
						...mcpFixtureContext("org_story"),
					})
					s.loaded("window", { window: MCP_WINDOW, nowMs: MCP_NOW })
					// One tool and no failure series: one sparkline and one chart to mount.
					s.loaded("overview", {
						...OVERVIEW,
						tools: Arr.take(OVERVIEW.tools, 1),
						errorSeries: [],
					})
					s.loaded("chartRuntime", {})
					s.loaded("themeColors", {})
					s.expect(
						Locator.attr("href", "/mcp-servers/maple-ai/tools/run_sql?timePreset=1w"),
					).toExist()
					s.expect(Locator.attr("title", "View tools/list traces")).toHaveAttribute(
						"href",
						"/traces?services=%5B%22maple-ai%22%5D&rootOnly=false&attributeFilters=%5B%7B%22key%22%3A%22mcp.method.name%22%2C%22value%22%3A%22tools%2Flist%22%7D%5D&timePreset=1w",
					)
					s.expectMount(
						MountChart({
							chartId: "mcp-server-calls",
							ariaLabel: "Tool calls",
							renderer: "canvas",
							reportPlot: false,
						}),
					).expectMount(MirrorTooltipBody())
					s.expectMount(MountSparkline())
				}),
			),
		).resolves.toBeUndefined())
})

describe("the tool search", () => {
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

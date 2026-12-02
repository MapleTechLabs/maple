// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Tools tab's reads, links and controls, as the Foldkit `tools.scene` test checked them.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { SelectionArgs } from "../../../queries/agent-tools"
import { MirrorTooltipBody, MountChart } from "@maple/views/kit/charts/ChartMounts"
import { MountSparkline } from "@maple/views/kit/charts/Sparkline"
import * as Chart from "@maple/views/charts/chart"
import { assert, describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { agentFixtureContext } from "../fixtures"
import { RefreshAgentSessions } from "../Parts"
import type { Search } from "./messages"
import { ToolsMessage } from "./messages"
import { CompleteToolsReloadSpin, DebounceToolsSearch, ToolsPageNoDeps } from "./ToolsPage"
import { NO_TRACES, TOOLS_FACETS, TOOLS_NOW, TOOLS_WINDOW, toolsFixtureOf, toolsTotalsOf } from "./states"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const props = (search: Search) => ({ search, ...agentFixtureContext("org_story") })
const WINDOW = { window: TOOLS_WINDOW, nowMs: TOOLS_NOW }

type Steps = Story.Steps<typeof ToolsPageNoDeps>

const argsOf = (s: Steps, name: string) =>
	Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args

/** The pending navigation's URL, resolved. */
const navigated = (s: Steps | HtmlScene.Steps<typeof ToolsPageNoDeps>) => {
	const args = Option.getOrUndefined(Arr.findFirst(s.pending, (r) => r.command.name === Navigate.key))
		?.command.args
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null && "url" in args
		? decodeURIComponent(String(args.url))
		: null
}

/** A totals or breakdowns read's selection. */
const selectionOf = (args: unknown) => Schema.decodeUnknownSync(SelectionArgs)(args).selection

const READS = [
	"series",
	"scopeSeries",
	"totals",
	"breakdowns",
	"facets",
	"tabTotals",
	"tabBreakdowns",
] as const

/** A story with its window resolved and every read left out. */
const windowed = (search: Search) =>
	Effect.gen(function* () {
		const s = yield* Story.make(ToolsPageNoDeps, props(search))
		s.loaded("window", WINDOW)
		Arr.forEach([...READS, "presence", "chartRuntime", "themeColors"] as const, (name) =>
			s.keepPending(name),
		)
		return s
	})

describe("agent tools reads", () => {
	it("an unfiltered window reads the same totals and breakdowns for the page and the tab counts", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* windowed({})
					assert.deepStrictEqual(argsOf(s, "tabTotals"), argsOf(s, "totals"))
					assert.deepStrictEqual(argsOf(s, "tabBreakdowns"), argsOf(s, "breakdowns"))
				}),
			),
		).resolves.toBeUndefined())

	it("a filtered window reads the bare window for the tab counts", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* windowed({ tool: "Bash" })
					assert.strictEqual(selectionOf(argsOf(s, "totals")).tool, "Bash")
					assert.isUndefined(selectionOf(argsOf(s, "tabTotals")).tool)
					s.send(ToolsMessage.ClickedClearScope())
					assert.strictEqual(navigated(s), "/agent-sessions/tools")
				}),
			),
		).resolves.toBeUndefined())

	it("a metric or percentile in the URL changes no read; a filter changes the page's reads only", () =>
		expect(
			run(
				Effect.gen(function* () {
					const plain = yield* windowed({})
					const metric = yield* windowed({ metric: "error_rate", percentile: "p95" })
					const filtered = yield* windowed({ tool: "Bash" })
					Arr.forEach(READS, (read) =>
						assert.deepStrictEqual(argsOf(metric, read), argsOf(plain, read), read),
					)
					assert.notDeepEqual(argsOf(filtered, "totals"), argsOf(plain, "totals"))
					assert.deepStrictEqual(argsOf(filtered, "facets"), argsOf(plain, "facets"))
					assert.deepStrictEqual(argsOf(filtered, "tabTotals"), argsOf(plain, "tabTotals"))
				}),
			),
		).resolves.toBeUndefined())

	it("tiles, the failing chip and the table sort write the URL or the sort", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* windowed({})
					s.send(ToolsMessage.ClickedMetric({ metric: "error_rate" }))
					assert.strictEqual(navigated(s), "/agent-sessions/tools?metric=error_rate")
					s.send(ToolsMessage.ClickedMetric({ metric: "calls" }))
					assert.strictEqual(navigated(s), "/agent-sessions/tools")
					s.send(ToolsMessage.ToggledFailingOnly())
					assert.strictEqual(navigated(s), "/agent-sessions/tools?failing=true")
					s.send(ToolsMessage.ClickedTableSort({ key: "key" }))
					assert.deepStrictEqual(s.model.tableSort, { key: "key", dir: "asc" })
					s.send(ToolsMessage.ClickedTableSort({ key: "key" }))
					assert.deepStrictEqual(s.model.tableSort, { key: "key", dir: "desc" })
				}),
			),
		).resolves.toBeUndefined())

	it("a percentile press writes it, p90 as the default; the pressed one writes nothing", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* windowed({})
					s.send(ToolsMessage.ClickedPercentile({ percentile: "p95", index: 2 }))
					assert.strictEqual(navigated(s), "/agent-sessions/tools?percentile=p95")
					s.send(ToolsMessage.ClickedPercentile({ percentile: "p90", index: 1 }))
					assert.isFalse(Arr.some(s.pending, (r) => r.command.name === Navigate.key))
					assert.strictEqual(s.model.percentileHighlight, 1)
				}),
			),
		).resolves.toBeUndefined())

	it("a typed search writes the trimmed query once its debounce ends", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* windowed({})
					s.send(ToolsMessage.ChangedSearchInput({ value: " fi" }))
					s.resolve(DebounceToolsSearch, ToolsMessage.CompletedSearchDebounce({ version: 1 }))
					assert.strictEqual(navigated(s), "/agent-sessions/tools?q=fi")
					s.send(ToolsMessage.ChangedSearchInput({ value: " file " }))
					s.resolve(DebounceToolsSearch, ToolsMessage.CompletedSearchDebounce({ version: 2 }))
					assert.strictEqual(navigated(s), "/agent-sessions/tools?q=file")
				}),
			),
		).resolves.toBeUndefined())

	it("Reload re-reads the window up to now, refreshes the reads and spins until its own version", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* windowed({})
					s.send(ToolsMessage.ClickedReload())
					s.resolve(RefreshAgentSessions, Component.noop)
					assert.propertyVal(argsOf(s, "window"), "refreshVersion", 1)
					s.keepPending("window")
					assert.isTrue(s.model.isReloading)
					s.resolve(CompleteToolsReloadSpin, ToolsMessage.CompletedReloadSpin({ version: 1 }))
					assert.isFalse(s.model.isReloading)
				}),
			),
		).resolves.toBeUndefined())
})

describe("agent tools view", () => {
	/** The scope chart's mounts and one spark per tool row, acknowledged running. */
	const chartsMounted = (s: HtmlScene.Steps<typeof ToolsPageNoDeps>, label: string, sparks: number) => {
		s.expectMount(
			MountChart({
				chartId: "agent-tools-scope-chart",
				ariaLabel: label,
				renderer: "canvas",
				reportPlot: false,
			}),
		).expectMount(MirrorTooltipBody())
		Arr.forEach(Arr.range(1, sparks), () => s.expectMount(MountSparkline()))
	}

	const shown = (search: Search, tools?: ReturnType<typeof toolsFixtureOf>["tools"]) =>
		Effect.gen(function* () {
			const s = yield* HtmlScene.make(ToolsPageNoDeps, props(search))
			const selection = {
				...TOOLS_WINDOW,
				tool: search.tool,
				model: search.model,
				service: undefined,
				env: undefined,
				search: undefined,
				failingOnly: undefined,
			}
			const data = toolsFixtureOf(selection)
			// One row, so one spark: a scene acknowledges each mount by its args alone.
			const breakdowns = { tools: tools ?? Arr.filter(data.tools, (row) => row.key === "read_file") }
			s.given(
				{
					searchInput: "",
					searchVersion: 0,
					lastSentQuery: "",
					routeQuery: "",
					refreshVersion: 0,
					isReloading: false,
					tableSort: { key: "calls", dir: "desc" },
					chart: Chart.init(),
					percentileHighlight: 0,
				},
				{
					window: WINDOW,
					series: { data: data.series, seriesKind: data.seriesKind },
					scopeSeries: { data: data.scopeSeries, seriesKind: "none" },
					totals: toolsTotalsOf(selection),
					breakdowns,
					facets: TOOLS_FACETS,
					tabTotals: toolsTotalsOf(selection),
					tabBreakdowns: breakdowns,
					presence: NO_TRACES,
					chartRuntime: {},
					themeColors: {},
				},
			)
			return s
		})

	it("each tool links to its page with the ambient scope, and a column head takes the sort", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown({ model: "claude-sonnet-5", timePreset: "1d" })
					chartsMounted(s, "Tool calls · claude-sonnet-5", 1)
					s.expect(HtmlLocator.role("link", { name: /read_file/ })).toHaveAttribute(
						"href",
						"/agent-sessions/tools/read_file?model=claude-sonnet-5&timePreset=1d",
					)
					s.expect(HtmlLocator.role("button", { name: "Errors" })).toHaveAttribute(
						"data-active",
						false,
					)
					s.click(HtmlLocator.role("button", { name: "Errors" }))
					s.expect(HtmlLocator.role("button", { name: "Errors" })).toHaveAttribute(
						"data-active",
						"",
					)
					s.expect(HtmlLocator.role("button", { name: "Calls" })).toHaveAttribute(
						"data-active",
						false,
					)
				}),
			),
		).resolves.toBeUndefined())

	it("a tool and model scope show as chips that clear one at a time", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown({ tool: "read_file", model: "claude-sonnet-5" })
					chartsMounted(s, "Tool calls · read_file · claude-sonnet-5", 1)
					s.click(HtmlLocator.role("button", { name: "Remove model claude-sonnet-5" }))
					assert.strictEqual(navigated(s), "/agent-sessions/tools?tool=read_file")
					s.click("Clear all")
					assert.strictEqual(navigated(s), "/agent-sessions/tools")
				}),
			),
		).resolves.toBeUndefined())

	it("no tool calls in the window shows the traces on-ramp", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown({}, [])
					s.expect(Locator.text("No agent tool calls in this window")).toExist()
					s.expect(Locator.text("Tool calls")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())
})

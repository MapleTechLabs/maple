import { OrgId, TraceId } from "@maple/domain"
import { Option, Result, Schema, Array as Arr, String as Str } from "effect"
import {
	Command,
	expect as expectView,
	expectOutMessage,
	given,
	Mount,
	placeholder,
	role,
	scene,
	text,
	type,
	withViewInputs,
} from "foldkit/scene"
import { describe, expect, test } from "vitest"
import * as Chart from "@maple/views/charts/chart"
import { ResolveThemeColors, ThemeMessage } from "@maple/views/charts/theme-colors"
import * as LogsExplorer from "@maple/views/logs/explorer"
import * as Dialog from "@maple/views/ui/dialog"
import * as Tabs from "@maple/views/ui/tabs"
import * as LogsStream from "@maple/views/ui/logs/logs-stream"
import type { LogRecord } from "@maple/views/ui/logs/log-row-view"
import { VirtualizeLogStream } from "@maple/views/ui/logs/virtualize"
import { PageOutMessage, type PageContext } from "../../contract"
import { Message } from "./message"
import type { Model } from "./model"
import { contextChanged, init, routeChanged, update } from "./update"
import { view as pageView } from "./view"

const { FetchFacets, FetchFirstPage, FetchVolume, MountFilterRail, WaitSearchDebounce } =
	LogsExplorer.Commands

const orgId = Schema.decodeSync(OrgId)("org_acme")
const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }
const window = { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:00:00" }
const later = { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:05:00" }
const NOW = Date.parse("2026-10-01T12:00:00Z")

const pageUpdate = (model: Model, message: Message) => update(model, message, context)
const view = withViewInputs(pageView, { context })()
const ex = (message: LogsExplorer.Message) => Message.GotExplorerMessage({ message })

/** The first command of `name` in a step's commands. */
const commandNamed = (
	commands: ReadonlyArray<{ readonly name: string; readonly args?: Record<string, unknown> }> | undefined,
	name: string,
) => Option.getOrUndefined(Arr.findFirst(commands ?? [], (command) => command.name === name))

const log = (index: number): LogRecord => ({
	timestamp: `2026-10-01T11:${Str.padStart(2, "0")(String(59 - (index % 60)))}:00.000Z`,
	exactTimestamp: `2026-10-01 11:${Str.padStart(2, "0")(String(59 - (index % 60)))}:00.000000000`,
	severityText: index % 10 === 0 ? "WARN" : "INFO",
	severityNumber: 9,
	serviceName: "checkout",
	body: `GET /cart/${index} 200`,
	traceId: undefined,
	spanId: undefined,
	logAttributes: {},
	resourceAttributes: {},
})

const page = (from: number, count: number, cursor: string | null) => ({
	logs: Array.from({ length: count }, (_, i) => log(from + i)),
	cursor,
})

const names = (commands: ReadonlyArray<{ readonly name: string }> | undefined) =>
	Arr.map(commands ?? [], ({ name }) => name)

/** Entered and windowed: every query in flight. */
const windowed = (search = {}): Model => {
	const entered = init({ search }, context).model
	return pageUpdate(
		pageUpdate(entered, Message.CompletedResolveWindow({ window, nowMs: NOW, mode: "Load" })).model,
		ex(LogsExplorer.Message.MountedFilterRail()),
	).model
}

/** The first page has arrived (100 rows and a cursor, so more pages exist). */
const withFirstPage = (): Model =>
	pageUpdate(
		windowed(),
		ex(
			LogsExplorer.Message.CompletedFetchFirstPage({
				key: windowed().explorer.firstPage.key ?? "",
				result: Result.succeed(page(0, 100, "cursor-1")),
			}),
		),
	).model

const streamWindow = (from: number, to: number) =>
	LogsStream.Message.ChangedVirtualWindow({
		rows: Array.from({ length: to - from + 1 }, (_, i) => ({ index: from + i, start: (from + i) * 37 })),
		totalSize: 100 * 37,
	})

const mounts = [
	Mount.resolve(ResolveThemeColors, ThemeMessage.ResolvedThemeColors({ colors: {} })),
	Mount.resolve(MountFilterRail, LogsExplorer.Message.MountedFilterRail()),
]

describe("logs list", () => {
	test("entry resolves the window; the resolved window starts the explorer's reads, facets once the rail mounts", () => {
		expect(names(init({ search: {} }, context).commands)).toContain("ResolveLogsWindow")
		const resolved = pageUpdate(
			init({ search: {} }, context).model,
			Message.CompletedResolveWindow({ window, nowMs: NOW, mode: "Load" }),
		)
		expect(names(resolved.commands)).toEqual(
			expect.arrayContaining([FetchFirstPage.name, FetchVolume.name]),
		)
		const mounted = pageUpdate(resolved.model, ex(LogsExplorer.Message.MountedFilterRail()))
		expect(names(mounted.commands)).toEqual([FetchFacets.name])
	})

	test("the org namespace pin overrides the URL's namespace filters in the request", () => {
		const resolved = update(
			init(
				{ search: { namespaces: ["a"], excludedNamespaces: ["b"] } },
				{ ...context, pinnedNamespace: "shop" },
			).model,
			Message.CompletedResolveWindow({ window, nowMs: NOW, mode: "Load" }),
			{ ...context, pinnedNamespace: "shop" },
		)
		const list = commandNamed(resolved.commands, FetchFirstPage.name)
		expect(list?.args?.["request"]).toMatchObject({
			filters: { namespaces: ["shop"], excludedNamespaces: undefined },
		})
	})

	test("rows render with the footer saying more are available", () => {
		scene(
			{ update: pageUpdate, view },
			given(withFirstPage()),
			...mounts,
			Mount.resolve(VirtualizeLogStream, streamWindow(0, 20)),
			expectView(role("log")).toExist(),
			expectView(text("GET /cart/3 200")).toExist(),
			expectView(text("Showing 100 logs, more available")).toExist(),
		)
	})

	test("a workspace that never sent logs sees setup before the first page answers", () => {
		const model = pageUpdate(
			windowed(),
			Message.CompletedLoadSignalPresence({
				result: Result.succeed({ logs: { status: "absent", lastSeenMs: null } }),
			}),
		).model
		expect(names(init({ search: {} }, context).commands)).toContain("LoadLogsSignalPresence")
		scene(
			{ update: pageUpdate, view },
			given(model),
			...mounts,
			expectView(text("No logs yet")).toExist(),
		)
	})

	test("ticking a severity writes it to the URL search", () => {
		const model = pageUpdate(
			withFirstPage(),
			ex(LogsExplorer.Message.ToggledFacetOption({ facet: "severities", name: "WARN" })),
		)
		expect(model.outMessage).toEqual(
			PageOutMessage.RequestedNavigation({
				url: "/logs?severities=%5B%22WARN%22%5D",
				isReplace: false,
			}),
		)
	})

	test("Clear in the rail and the empty state's Clear filters drop every filter, keeping the window", () => {
		const search = {
			services: ["api"],
			severities: ["ERROR"],
			attrs: ["log:k=v"],
			whereClause: 'attr.k = "v"',
			attributeFilters: [{ key: "k", value: "v" }],
			timePreset: "1h",
		}
		const model = windowed(search)
		const cleared = PageOutMessage.RequestedNavigation({ url: "/logs?timePreset=1h", isReplace: false })
		expect(pageUpdate(model, ex(LogsExplorer.Message.ClickedClearAllFilters())).outMessage).toEqual(
			cleared,
		)
		expect(pageUpdate(model, Message.ClickedClearFilters()).outMessage).toEqual(cleared)
	})

	test("Clear exclusions drops negated facets and predicates, and a clause that set them", () => {
		const model = windowed({
			services: ["api"],
			excludedSeverities: ["DEBUG"],
			whereClause: 'attr.k != "v"',
			attributeFilters: [{ key: "k", value: "v", negated: true }],
		})
		expect(pageUpdate(model, Message.ClickedClearExclusions()).outMessage).toEqual(
			PageOutMessage.RequestedNavigation({ url: "/logs?services=%5B%22api%22%5D", isReplace: false }),
		)
	})

	test("a pasted trace id becomes the trace scope after the debounce", () => {
		const traceId = "4b1f2c3d4e5f60718293a4b5c6d7e8f9"
		const base = withFirstPage()
		const facets = {
			services: [],
			severities: [{ name: "INFO", count: 3 }],
			deploymentEnvs: [],
			namespaces: [],
		}
		const withFacets = pageUpdate(
			base,
			ex(
				LogsExplorer.Message.CompletedFetchFacets({
					key: base.explorer.facets.key ?? "",
					result: Result.succeed(facets),
				}),
			),
		).model
		scene(
			{ update: pageUpdate, view },
			given(withFacets),
			...mounts,
			Mount.resolve(VirtualizeLogStream, streamWindow(0, 20)),
			type(placeholder("Text or trace ID…"), traceId),
			Command.resolve(
				WaitSearchDebounce,
				LogsExplorer.Message.ElapsedSearchDebounce({ generation: 1 }),
			),
			expectOutMessage(
				PageOutMessage.RequestedNavigation({ url: `/logs?traceId=${traceId}`, isReplace: false }),
			),
		)
	})

	test("Reload re-resolves the window unsnapped and spins for the reload", () => {
		const reloaded = pageUpdate(withFirstPage(), Message.ClickedReload())
		expect(names(reloaded.commands)).toEqual(
			expect.arrayContaining(["ResolveLogsWindow", "CompleteLogsReloadSpin"]),
		)
		expect(reloaded.model.isReloading).toBe(true)
	})

	test("after a Reload a severity filter reads under the kept window; only a new preset re-resolves", () => {
		const reloaded = pageUpdate(withFirstPage(), Message.ClickedReload()).model
		const filtered = routeChanged(reloaded, { search: { severities: ["ERROR"] } }, context)
		expect(names(filtered.commands)).not.toContain("ResolveLogsWindow")
		expect(commandNamed(filtered.commands, FetchFirstPage.name)?.args?.["request"]).toMatchObject({
			...window,
			filters: { severities: ["ERROR"] },
		})
		const moved = routeChanged(
			filtered.model,
			{ search: { severities: ["ERROR"], timePreset: "1h" } },
			context,
		)
		expect(Arr.map(moved.commands ?? [], ({ name, args }) => [name, args?.["mode"]])).toEqual([
			["ResolveLogsWindow", "Refresh"],
		])
	})

	test("dragging across the volume bars zooms to those buckets, as a replace", () => {
		const base = windowed({ timePreset: "1h" })
		const buckets = Arr.map(["11:00", "11:05", "11:10"], (t) => ({
			bucket: `2026-10-01 ${t}:00`,
			counts: { INFO: 4 },
		}))
		const loaded = pageUpdate(
			base,
			ex(
				LogsExplorer.Message.CompletedFetchVolume({
					key: base.explorer.volume.key ?? "",
					result: Result.succeed(buckets),
				}),
			),
		).model
		const focus = (key: string) =>
			ex(
				LogsExplorer.Message.GotVolumeChartMessage({
					message: Chart.Message.ChangedChartFocus({ maybeKey: Option.some(key) }),
				}),
			)
		const pressed = Arr.reduce(
			[
				focus(Arr.getUnsafe(buckets, 0).bucket),
				ex(LogsExplorer.Message.PressedVolumeChart()),
				focus(Arr.getUnsafe(buckets, 1).bucket),
			],
			loaded,
			(model, message) => pageUpdate(model, message).model,
		)
		expect(pageUpdate(pressed, ex(LogsExplorer.Message.ReleasedVolumeChart())).outMessage).toEqual(
			PageOutMessage.RequestedNavigation({
				url: "/logs?startTime=2026-10-01+11%3A00%3A00&endTime=2026-10-01+11%3A10%3A00",
				isReplace: true,
			}),
		)
	})

	test("the sheet's trace link points at the trace; a host log gets the Infrastructure tab", () => {
		const traceId = Schema.decodeSync(TraceId)("4bf92f3577b34da6a3ce929d0e0e4736")
		const hosted = { ...log(0), traceId, resourceAttributes: { "host.name": "web-1" } }
		const loaded = pageUpdate(
			windowed(),
			ex(
				LogsExplorer.Message.CompletedFetchFirstPage({
					key: windowed().explorer.firstPage.key ?? "",
					result: Result.succeed({ logs: [hosted], cursor: null }),
				}),
			),
		).model
		const opened = pageUpdate(
			loaded,
			ex(
				LogsExplorer.Message.GotStreamMessage({
					message: LogsStream.Message.ClickedRow({ index: 0 }),
				}),
			),
		).model
		expect(opened.explorer.detail.tabs.values).toEqual([
			"attributes",
			"trace",
			"context",
			"raw",
			"infrastructure",
		])
		scene(
			{ update: pageUpdate, view },
			given(opened),
			Mount.resolve(Dialog.MountDialog, Dialog.Message.CompletedMountDialog()),
			...mounts,
			Mount.resolve(VirtualizeLogStream, streamWindow(0, 0)),
			Mount.resolve(
				Tabs.MeasureTabIndicator,
				Tabs.Message.MeasuredIndicator({
					rect: { left: 16, right: 420, top: 4, bottom: 5, width: 122, height: 32 },
				}),
			),
			expectView(role("link", { name: /trace:/ })).toHaveAttr(
				"href",
				`/traces/${traceId}?t=${encodeURIComponent(hosted.timestamp)}`,
			),
		)
	})
})

describe("logs list time zone", () => {
	test("a new zone re-resolves the window; a new pin re-reads the kept one", () => {
		const model = windowed()
		const zoned = contextChanged(model, { ...context, timeZone: "America/New_York" })
		expect(names(zoned.commands)).toEqual(["ResolveLogsWindow"])
		const rezoned = update(
			zoned.model,
			Message.CompletedResolveWindow({ window: later, nowMs: NOW, mode: "Load" }),
			{ ...context, timeZone: "America/New_York" },
		).model
		const pinned = contextChanged(rezoned, {
			...context,
			timeZone: "America/New_York",
			pinnedNamespace: "shop",
		})
		expect(names(pinned.commands)).not.toContain("ResolveLogsWindow")
		expect(names(pinned.commands)).toContain(FetchFirstPage.name)
	})
})

import { Option, Result, Array as Arr, String as Str } from "effect"
import { Submodel } from "foldkit"
import {
	click,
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
import * as Chart from "../../charts/chart"
import { MountChart } from "../../charts/chart-mounts"
import { ResolveThemeColors, ThemeMessage } from "../../charts/theme-colors"
import { toLoadFailure } from "../../data/load-failure"
import type { LogRecord } from "../../ui/logs/log-row-view"
import * as LogsStream from "../../ui/logs/logs-stream"
import { VirtualizeLogStream } from "../../ui/logs/virtualize"
import * as LogsExplorer from "../explorer"
import {
	FetchFacets,
	FetchFirstPage,
	FetchNextPage,
	FetchPatterns,
	FetchVolume,
	MountFilterRail,
	WaitSearchDebounce,
} from "./command"

const window = { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:00:00" }
const later = { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:05:00" }

const inputOf = (
	query: LogsExplorer.LogsQuery = {},
	overrides: Partial<LogsExplorer.Input> = {},
): LogsExplorer.Input => ({
	query,
	window,
	pinnedNamespace: null,
	timeZone: "UTC",
	scope: "org_acme",
	links: { trace: (traceId) => `/traces/${traceId}`, log: Option.none() },
	...overrides,
})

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

/** Every piece the hosts mount, over one Model, in one tree. */
const explorerView = Submodel.defineView<
	LogsExplorer.Model,
	LogsExplorer.Message,
	{ query: LogsExplorer.LogsQuery }
>((model, { query }, h) =>
	h.div(
		[],
		[
			h.submodel({
				slotId: "rail",
				model,
				view: LogsExplorer.railView,
				viewInputs: { query, pinnedNamespace: null },
				toParentMessage: (m) => m,
			}),
			h.submodel({
				slotId: "volume",
				model,
				view: LogsExplorer.volumeView,
				viewInputs: { timeZone: "UTC", canSelectRange: true },
				toParentMessage: (m) => m,
			}),
			h.submodel({
				slotId: "chips",
				model,
				view: LogsExplorer.chipsView,
				viewInputs: { query, pinnedNamespace: null },
				toParentMessage: (m) => m,
			}),
			h.submodel({
				slotId: "stream",
				model,
				view: LogsExplorer.streamView,
				viewInputs: { query, timeZone: "UTC" },
				toParentMessage: (m) => m,
			}),
		],
	),
)

const programOf = (query: LogsExplorer.LogsQuery = {}) => ({
	update: (model: LogsExplorer.Model, message: LogsExplorer.Message) =>
		LogsExplorer.update(model, message, inputOf(query)),
	view: withViewInputs(explorerView, { query })(),
})

const mounts = [
	Mount.resolve(ResolveThemeColors, ThemeMessage.ResolvedThemeColors({ colors: {} })),
	Mount.resolve(MountFilterRail, LogsExplorer.Message.MountedFilterRail()),
]

/** Loaded under `window` with the rail mounted: every read in flight. */
const loaded = (query: LogsExplorer.LogsQuery = {}, hasPatterns = false): LogsExplorer.Model => {
	const entered = { ...LogsExplorer.init({ id: "logs" }).model, hasPatterns, isSourceRead: true }
	const windowed = LogsExplorer.load(entered, inputOf(query)).model
	return LogsExplorer.update(windowed, LogsExplorer.Message.MountedFilterRail(), inputOf(query)).model
}

const withFirstPage = (): LogsExplorer.Model => {
	const model = loaded()
	return LogsExplorer.update(
		model,
		LogsExplorer.Message.CompletedFetchFirstPage({
			key: model.firstPage.key ?? "",
			result: Result.succeed(page(0, 100, "cursor-1")),
		}),
		inputOf(),
	).model
}

const streamWindow = (from: number, to: number) =>
	LogsStream.Message.ChangedVirtualWindow({
		rows: Array.from({ length: to - from + 1 }, (_, i) => ({ index: from + i, start: (from + i) * 37 })),
		totalSize: 100 * 37,
	})

const windowOf = (from: number, to: number) =>
	LogsExplorer.Message.GotStreamMessage({ message: streamWindow(from, to) })

const step = (model: LogsExplorer.Model, message: LogsExplorer.Message, query: LogsExplorer.LogsQuery = {}) =>
	LogsExplorer.update(model, message, inputOf(query))

describe("logs explorer", () => {
	test("nothing is read until the host resolves a window; then the stream, volume and keys, and facets once the rail mounts", () => {
		const entered = LogsExplorer.init({ id: "logs" }).model
		expect(names(LogsExplorer.load(entered, inputOf({}, { window: null })).commands)).toEqual([])
		const windowed = LogsExplorer.load(entered, inputOf())
		expect(names(windowed.commands)).toEqual(
			expect.arrayContaining([FetchFirstPage.name, FetchVolume.name, "FetchLogAttributeKeys"]),
		)
		expect(names(windowed.commands)).not.toContain(FetchFacets.name)
		const mounted = step(windowed.model, LogsExplorer.Message.MountedFilterRail())
		expect(names(mounted.commands)).toEqual([FetchFacets.name])
		expect(names(step(mounted.model, LogsExplorer.Message.MountedFilterRail()).commands)).toEqual([])
	})

	test("the stream carries every filter; the histogram drops the body search; an app pin overrides the URL's namespaces", () => {
		const query = {
			severities: ["ERROR"],
			search: "timeout",
			namespaces: ["a"],
			excludedNamespaces: ["b"],
		}
		const requests = Arr.map(
			LogsExplorer.load(
				LogsExplorer.init({ id: "logs" }).model,
				inputOf(query, { pinnedNamespace: "shop" }),
			).commands ?? [],
			(command) => [command.name, command.args?.["request"]] as const,
		)
		const requestOf = (name: string) =>
			Option.getOrUndefined(
				Option.map(
					Arr.findFirst(requests, ([found]) => found === name),
					([, request]) => request,
				),
			)
		const list = requestOf(FetchFirstPage.name)
		const volume = requestOf(FetchVolume.name)
		expect(list).toMatchObject({
			filters: { severities: ["ERROR"], search: "timeout", namespaces: ["shop"] },
		})
		expect(list).not.toHaveProperty(["filters", "excludedNamespaces"], ["b"])
		expect(volume).toMatchObject({ filters: { severities: ["ERROR"], namespaces: ["shop"] } })
		expect(volume).toHaveProperty(["filters", "search"], undefined)
	})

	test("a first page for a superseded window is dropped", () => {
		const first = loaded()
		const second = LogsExplorer.load(first, inputOf({}, { window: later }))
		const late = step(
			second.model,
			LogsExplorer.Message.CompletedFetchFirstPage({
				key: first.firstPage.key ?? "",
				result: Result.succeed(page(0, 3, null)),
			}),
		)
		expect(late.model.firstPage).toEqual(second.model.firstPage)
		expect(late.model.stream.rows).toHaveLength(0)
	})

	test("reaching the end of the window fetches the next page once, and appends it", () => {
		const model = withFirstPage()
		expect(names(step(model, windowOf(0, 40)).commands)).toEqual([])
		const nearEnd = step(model, windowOf(60, 85))
		expect(names(nearEnd.commands)).toEqual([FetchNextPage.name])
		expect(nearEnd.commands?.[0]?.args?.["request"]).toMatchObject({ cursor: "cursor-1" })
		expect(names(step(nearEnd.model, windowOf(61, 86)).commands)).toEqual([])
		const appended = step(
			nearEnd.model,
			LogsExplorer.Message.CompletedFetchNextPage({
				key: model.firstPage.key ?? "",
				generation: nearEnd.model.pagination.generation,
				result: Result.succeed(page(100, 100, null)),
			}),
		)
		expect(appended.model.stream.rows).toHaveLength(200)
	})

	test("a failed next page waits for Try again instead of ending the list", () => {
		const nearEnd = step(withFirstPage(), windowOf(60, 85)).model
		const answer = (result: Result.Result<ReturnType<typeof page>, ReturnType<typeof toLoadFailure>>) =>
			LogsExplorer.Message.CompletedFetchNextPage({
				key: nearEnd.firstPage.key ?? "",
				generation: nearEnd.pagination.generation,
				result,
			})
		const failed = step(nearEnd, answer(Result.fail(toLoadFailure("injected")))).model
		expect(names(step(failed, windowOf(61, 86)).commands)).toEqual([])
		scene(
			programOf(),
			given(failed),
			...mounts,
			Mount.resolve(VirtualizeLogStream, streamWindow(60, 85)),
			expectView(text("Couldn't load more logs")).toExist(),
			click(role("button", { name: "Try again" })),
			Command.resolve(FetchNextPage, answer(Result.succeed(page(100, 3, null)))),
			expectView(text("Couldn't load more logs")).not.toExist(),
			expectView(text("103 logs")).toExist(),
		)
	})

	test("rows render with the footer saying more are available", () => {
		scene(
			programOf(),
			given(withFirstPage()),
			...mounts,
			Mount.resolve(VirtualizeLogStream, streamWindow(0, 20)),
			expectView(role("log")).toExist(),
			expectView(text("GET /cart/3 200")).toExist(),
			expectView(text("Showing 100 logs, more available")).toExist(),
		)
	})

	test("a failed volume read shows its failure instead of vanishing", () => {
		const base = loaded()
		const model = step(
			base,
			LogsExplorer.Message.CompletedFetchVolume({
				key: base.volume.key ?? "",
				result: Result.fail(toLoadFailure("volume store down")),
			}),
		).model
		scene(
			programOf(),
			given(model),
			...mounts,
			expectView(text(toLoadFailure("volume store down").message)).toExist(),
		)
	})

	test("an empty volume strip still mounts the plot, under a header that says 0 logs", () => {
		const base = loaded()
		const model = step(
			base,
			LogsExplorer.Message.CompletedFetchVolume({
				key: base.volume.key ?? "",
				result: Result.succeed([]),
			}),
		).model
		scene(
			programOf(),
			given(model),
			...mounts,
			Mount.resolve(MountChart, Chart.Message.CompletedMountChart()),
			expectView(text("0 logs")).toExist(),
		)
	})

	test("ticking a severity asks the host for the new query", () => {
		expect(
			step(
				withFirstPage(),
				LogsExplorer.Message.ToggledFacetOption({ facet: "severities", name: "WARN" }),
			).outMessage,
		).toEqual(
			LogsExplorer.OutMessage.ChangedQuery({
				query: { severities: ["WARN"], excludedSeverities: undefined },
				isReplace: false,
			}),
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
		const withFacets = step(
			base,
			LogsExplorer.Message.CompletedFetchFacets({
				key: base.facets.key ?? "",
				result: Result.succeed(facets),
			}),
		).model
		scene(
			programOf(),
			given(withFacets),
			...mounts,
			Mount.resolve(VirtualizeLogStream, streamWindow(0, 20)),
			type(placeholder("Text or trace ID…"), traceId),
			Command.resolve(
				WaitSearchDebounce,
				LogsExplorer.Message.ElapsedSearchDebounce({ generation: 1 }),
			),
			expectOutMessage(
				LogsExplorer.OutMessage.ChangedQuery({
					query: { search: undefined, traceId },
					isReplace: false,
				}),
			),
		)
	})

	test("the active filter count covers facets, attribute filters, the search and the trace scope", () => {
		expect(LogsExplorer.activeFilterCount({ columns: ["a"], mode: "patterns" })).toBe(0)
		expect(LogsExplorer.activeFilterCount({ search: "timeout" })).toBe(1)
		expect(
			LogsExplorer.activeFilterCount({ attrs: ["log:k=v"], traceId: "abc", severities: ["ERROR"] }),
		).toBe(3)
	})

	test("removing a chip drops only its filter", () => {
		const query = { severities: ["ERROR"], attrs: ["log:job.id=42", "!res:host.name=web-1"] }
		const removed = step(
			withFirstPage(),
			LogsExplorer.Message.RemovedFilterChip({ chipId: "attrs:log:job.id=42" }),
			query,
		)
		expect(removed.outMessage).toMatchObject({
			_tag: "ChangedQuery",
			query: { severities: ["ERROR"], attrs: ["!res:host.name=web-1"] },
		})
	})

	test("dragging across the volume bars asks the host for those buckets", () => {
		const base = loaded()
		const buckets = Arr.map(["11:00", "11:05", "11:10"], (t) => ({
			bucket: `2026-10-01 ${t}:00`,
			counts: { INFO: 4 },
		}))
		const withVolume = step(
			base,
			LogsExplorer.Message.CompletedFetchVolume({
				key: base.volume.key ?? "",
				result: Result.succeed(buckets),
			}),
		).model
		const focus = (key: string) =>
			LogsExplorer.Message.GotVolumeChartMessage({
				message: Chart.Message.ChangedChartFocus({ maybeKey: Option.some(key) }),
			})
		const pressed = Arr.reduce(
			[
				focus(Arr.getUnsafe(buckets, 0).bucket),
				LogsExplorer.Message.PressedVolumeChart(),
				focus(Arr.getUnsafe(buckets, 1).bucket),
			],
			withVolume,
			(model, message) => step(model, message).model,
		)
		const released = step(pressed, LogsExplorer.Message.ReleasedVolumeChart())
		expect(released.outMessage).toEqual(
			LogsExplorer.OutMessage.ChoseTimeRange({
				startTime: "2026-10-01 11:00:00",
				endTime: "2026-10-01 11:10:00",
			}),
		)
		expect(released.model.volumeBrush.isSelecting).toBe(false)
		const clicked = step(released.model, LogsExplorer.Message.PressedVolumeChart()).model
		expect(step(clicked, LogsExplorer.Message.ReleasedVolumeChart()).outMessage).toBeUndefined()
	})
})

describe("logs explorer patterns", () => {
	const patterns = {
		patterns: [
			{
				template: "GET /cart/<*> 200",
				count: 90,
				sample: "GET /cart/7 200",
				severityCounts: { INFO: 90 },
				serviceCounts: { checkout: 90 },
			},
		],
		totalSampled: 100,
		isTruncated: false,
	}

	test("a source without patterns never offers the mode, even on a patterns URL", () => {
		const model = loaded({ mode: "patterns" })
		expect(LogsExplorer.isPatternsShown(model, { mode: "patterns" })).toBe(false)
		expect(names(LogsExplorer.load(model, inputOf({ mode: "patterns" })).commands)).not.toContain(
			FetchPatterns.name,
		)
		scene(
			programOf(),
			given(withFirstPage()),
			...mounts,
			Mount.resolve(VirtualizeLogStream, streamWindow(0, 20)),
			expectView(role("radio", { name: "Patterns" })).not.toExist(),
		)
	})

	test("a patterns URL reads nothing for the main view until the source says which read it needs", () => {
		const windowed = LogsExplorer.load(
			LogsExplorer.init({ id: "logs" }).model,
			inputOf({ mode: "patterns" }),
		)
		expect(names(windowed.commands)).not.toContain(FetchFirstPage.name)
		expect(names(windowed.commands)).not.toContain(FetchPatterns.name)
		const without = step(
			windowed.model,
			LogsExplorer.Message.CompletedReadSource({ hasPatterns: false }),
			{ mode: "patterns" },
		)
		expect(names(without.commands)).toContain(FetchFirstPage.name)
	})

	test("a source with patterns reads them in patterns mode, in place of the stream", () => {
		const read = step(
			LogsExplorer.init({ id: "logs" }).model,
			LogsExplorer.Message.CompletedReadSource({ hasPatterns: true }),
			{ mode: "patterns" },
		)
		expect(names(read.commands)).toContain(FetchPatterns.name)
		expect(names(read.commands)).not.toContain(FetchFirstPage.name)
	})

	test("a pattern opens the list searching its longest literal token", () => {
		const model = loaded({ mode: "patterns" }, true)
		const answered = step(
			model,
			LogsExplorer.Message.CompletedFetchPatterns({
				key: model.patterns.key ?? "",
				result: Result.succeed(patterns),
			}),
			{ mode: "patterns" },
		).model
		scene(
			programOf({ mode: "patterns" }),
			given(answered),
			...mounts,
			expectView(text("1 patterns from 100 logs")).toExist(),
			click(role("button", { name: /90 logs: GET \/cart/ })),
			expectOutMessage(
				LogsExplorer.OutMessage.ChangedQuery({
					query: { mode: undefined, search: "/cart/" },
					isReplace: false,
				}),
			),
		)
	})
})

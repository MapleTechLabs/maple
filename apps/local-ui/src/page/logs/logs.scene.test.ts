import { SpanId, TraceId } from "@maple/domain"
import { LOCAL_ORG_ID } from "@maple/query-engine/local"
import * as LogsExplorer from "@maple/views/logs/explorer"
import { ResolveThemeColors, ThemeMessage } from "@maple/views/charts/theme-colors"
import type { LogRecord } from "@maple/views/ui/logs/log-row-view"
import * as LogsStream from "@maple/views/ui/logs/logs-stream"
import { VirtualizeLogStream } from "@maple/views/ui/logs/virtualize"
import { Option, Result, Array as Arr, Record as Rec, String as Str } from "effect"
import {
	click,
	expect as expectView,
	expectOutMessage,
	given,
	Mount,
	role,
	scene,
	text,
	withViewInputs,
} from "foldkit/scene"
import { describe, expect, test } from "vitest"
import { boundsForRange, snapToMinute } from "../../lib/time"
import { type PageContext, PageOutMessage } from "../contract"
import type { PageViewInputs } from "../kit/inputs"
import { traceHash } from "../kit/log-sheet"
import { Message } from "./message"
import type { Model } from "./model"
import { logsQueryOf, paramsOf } from "./query"
import { init, locationChanged, update } from "./update"
import { view as pageView } from "./view"

const { FetchFirstPage, FetchPatterns, MountFilterRail } = LogsExplorer.Commands

const contextAt = (search = ""): PageContext => ({
	env: { apiBase: "", port: "4318", otlpEndpoint: "http://127.0.0.1:4318", isHosted: false },
	location: { path: "/logs", search },
	rememberedRange: "1h",
	timeFormat: { locale: "en-US", timeZone: "UTC" },
	canGoBack: false,
})
const context = contextAt()
const NOW = Date.parse("2026-10-01T12:00:30Z")

const inputsOf = (pageContext: PageContext): PageViewInputs => ({
	context: pageContext,
	presenceOf: () => ({ status: "unknown", lastSeenMs: null }),
	presenceNowMs: NOW,
	clockMs: 0,
	hasNewDataSince: () => false,
})

const programAt = (pageContext: PageContext) => ({
	update: (model: Model, message: Message) => update(model, message, pageContext),
	view: withViewInputs(pageView, inputsOf(pageContext))(),
})

const ex = (message: LogsExplorer.Message) => Message.GotExplorerMessage({ message })

/** The first command of `name` in a step's commands. */
const commandNamed = (
	commands: ReadonlyArray<{ readonly name: string; readonly args?: Record<string, unknown> }> | undefined,
	name: string,
) => Option.getOrUndefined(Arr.findFirst(commands ?? [], (command) => command.name === name))
const names = (commands: ReadonlyArray<{ readonly name: string }> | undefined) =>
	Arr.map(commands ?? [], ({ name }) => name)

const log = (index: number, overrides: Partial<LogRecord> = {}): LogRecord => ({
	timestamp: `2026-10-01T11:59:${Str.padStart(2, "0")(String(59 - index))}.000Z`,
	exactTimestamp: `2026-10-01 11:59:${Str.padStart(2, "0")(String(59 - index))}.000000000`,
	severityText: "INFO",
	severityNumber: 9,
	serviceName: "storefront",
	body: `GET /item/${index} 200`,
	traceId: undefined,
	spanId: undefined,
	logAttributes: {},
	resourceAttributes: {},
	...overrides,
})

/** Entered with the clock read and the rail mounted: the explorer's reads in flight. */
const entered = (pageContext = context): Model => {
	const clocked = update(
		init(pageContext).model,
		Message.CompletedReadClock({ nowMs: NOW }),
		pageContext,
	).model
	return update(clocked, ex(LogsExplorer.Message.MountedFilterRail()), pageContext).model
}

const loaded = (logs: ReadonlyArray<LogRecord>, pageContext = context): Model => {
	const base = entered(pageContext)
	return update(
		base,
		ex(
			LogsExplorer.Message.CompletedFetchFirstPage({
				key: base.explorer.firstPage.key ?? "",
				result: Result.succeed({ logs, cursor: null }),
			}),
		),
		pageContext,
	).model
}

const mounts = [
	Mount.resolve(ResolveThemeColors, ThemeMessage.ResolvedThemeColors({ colors: {} })),
	Mount.resolve(MountFilterRail, LogsExplorer.Message.MountedFilterRail()),
]

const streamWindow = (from: number, to: number) =>
	LogsStream.Message.ChangedVirtualWindow({
		rows: Array.from({ length: to - from + 1 }, (_, i) => ({ index: from + i, start: (from + i) * 30 })),
		totalSize: (to + 1) * 30,
	})

describe("local logs", () => {
	test("entry reads the clock, then the explorer reads the remembered range around it", () => {
		expect(names(init(context).commands)).toContain("ReadLogsClock")
		const resolved = update(init(context).model, Message.CompletedReadClock({ nowMs: NOW }), context)
		const list = commandNamed(resolved.commands, FetchFirstPage.name)
		expect(list?.args?.["request"]).toMatchObject(boundsForRange("1h", snapToMinute(NOW)))
		expect(list?.args?.["key"]).toContain(LOCAL_ORG_ID)
	})

	test("a link from before the shared explorer opens on the same filters", () => {
		expect(
			logsQueryOf(new URLSearchParams("service=api&severity=ERROR&q=boom&attrs=log%3Aa%3D1")),
		).toMatchObject({
			services: ["api"],
			// The old scalar matched every spelling of its level.
			severities: ["ERROR", "Error", "error"],
			search: "boom",
			attrs: ["log:a=1"],
		})
	})

	test("a filter writes the explorer's spelling into the hash and drops the old one", () => {
		const pageContext = contextAt("service=api&range=1h")
		const toggled = update(
			loaded([log(1)], pageContext),
			ex(LogsExplorer.Message.ToggledFacetOption({ facet: "severities", name: "ERROR" })),
			pageContext,
		)
		expect(toggled.outMessage).toEqual(
			PageOutMessage.RequestedNavigation({
				hash: "#/logs?range=1h&services=api&severities=ERROR",
				isReplace: false,
			}),
		)
	})

	test("the hash round-trips every explorer param", () => {
		const query: LogsExplorer.LogsQuery = {
			services: ["api", "worker"],
			excludedSeverities: ["DEBUG"],
			deploymentEnvs: ["prod"],
			deploymentEnvMatchMode: "contains",
			attrs: ["!res:host.name=web-1"],
			attributeFilters: [{ key: "http.route", value: "/pay", matchMode: "contains" }],
			columns: ["http.route"],
			search: "timeout",
			traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
			mode: "patterns",
		}
		const params = new URLSearchParams()
		Arr.forEach(Rec.toEntries(paramsOf(query)), ([key, value]) => {
			if (typeof value === "string") params.set(key, value)
			else if (Arr.isArray(value)) Arr.forEach(value, (entry) => params.append(key, String(entry)))
		})
		expect(logsQueryOf(params)).toMatchObject(query)
	})

	test("an empty window asks the root for signal presence and shows the setup guide", () => {
		const base = entered()
		const empty = update(
			base,
			ex(
				LogsExplorer.Message.CompletedFetchFirstPage({
					key: base.explorer.firstPage.key ?? "",
					result: Result.succeed({ logs: [], cursor: null }),
				}),
			),
			context,
		)
		expect(empty.outMessage?._tag).toBe("RequestedSignalPresence")
		scene(programAt(context), given(empty.model), ...mounts, expectView(text("No logs found")).toExist())
	})

	test("rows render in the shared stream, and a click opens the sheet on that log", () => {
		const traced = log(1, {
			traceId: TraceId.make("4bf92f3577b34da6a3ce929d0e0e4736"),
			spanId: SpanId.make("00f067aa0ba902b7"),
		})
		const model = loaded([traced, log(2)])
		const opened = update(
			model,
			ex(
				LogsExplorer.Message.GotStreamMessage({
					message: LogsStream.Message.ClickedRow({ index: 0 }),
				}),
			),
			context,
		).model
		expect(opened.explorer.detail.log?.spanId).toBe("00f067aa0ba902b7")
		expect(
			traceHash(TraceId.make("4bf92f3577b34da6a3ce929d0e0e4736"), SpanId.make("00f067aa0ba902b7")),
		).toBe("#/traces/4bf92f3577b34da6a3ce929d0e0e4736?spanId=00f067aa0ba902b7")
		scene(
			programAt(context),
			given(model),
			...mounts,
			Mount.resolve(VirtualizeLogStream, streamWindow(0, 1)),
			expectView(text("GET /item/2 200")).toExist(),
			expectView(text("2 logs")).toExist(),
		)
	})

	test("Local's source mines patterns: the toggle shows and Patterns mode reads the clusters", () => {
		const withSource = update(
			loaded([log(1)]),
			ex(LogsExplorer.Message.CompletedReadSource({ hasPatterns: true })),
			context,
		).model
		scene(
			programAt(context),
			given(withSource),
			...mounts,
			Mount.resolve(VirtualizeLogStream, streamWindow(0, 0)),
			click(role("button", { name: "Patterns" })),
			expectOutMessage(
				PageOutMessage.RequestedNavigation({ hash: "#/logs?mode=patterns", isReplace: false }),
			),
		)
		const patterns = locationChanged(withSource, contextAt("mode=patterns"))
		expect(names(patterns.commands)).toEqual([FetchPatterns.name])
	})

	test("Back to an earlier search puts it back in the search box; a column pin leaves the draft", () => {
		const searched = locationChanged(loaded([log(1)]), contextAt("search=refused")).model
		expect(searched.explorer.searchText).toBe("refused")
		const back = locationChanged(searched, contextAt("search=timeout")).model
		expect(back.explorer.searchText).toBe("timeout")
		const typed = { ...back, explorer: { ...back.explorer, searchText: "time" } }
		expect(locationChanged(typed, contextAt("search=timeout&columns=a")).model.explorer.searchText).toBe(
			"time",
		)
	})

	test("an empty Patterns result keeps the List switch beside the setup guide", () => {
		const pageContext = contextAt("mode=patterns")
		const base = update(
			update(
				entered(pageContext),
				ex(LogsExplorer.Message.CompletedReadSource({ hasPatterns: true })),
				pageContext,
			).model,
			ex(LogsExplorer.Message.MountedFilterRail()),
			pageContext,
		).model
		const empty = update(
			base,
			ex(
				LogsExplorer.Message.CompletedFetchPatterns({
					key: base.explorer.patterns.key ?? "",
					result: Result.succeed({ patterns: [], totalSampled: 0, isTruncated: false }),
				}),
			),
			pageContext,
		).model
		scene(
			programAt(pageContext),
			given(empty),
			...mounts,
			expectView(text("No logs found")).toExist(),
			click(role("button", { name: "List" })),
			expectOutMessage(PageOutMessage.RequestedNavigation({ hash: "#/logs", isReplace: false })),
		)
	})

	test("Refresh within the same minute refetches in place; a new minute moves the window", () => {
		const model = loaded([log(1)])
		const same = update(model, Message.CompletedReadRefreshClock({ nowMs: NOW + 10_000 }), context)
		expect(same.outMessage).toEqual(PageOutMessage.RefetchedInPlace())
		expect(names(same.commands)).toEqual([FetchFirstPage.name])
		const moved = update(model, Message.CompletedReadRefreshClock({ nowMs: NOW + 60_000 }), context)
		expect(Option.getOrNull(moved.model.maybeAnchorMs)).toBe(snapToMinute(NOW + 60_000))
		expect(names(moved.commands)).toContain(FetchFirstPage.name)
	})
})

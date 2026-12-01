import { OrgId } from "@maple/domain"
import { MAX_TRACES_LIST_OFFSET } from "@maple/domain/query-engine"
import { Option, Result, Schema, Array as Arr, String as Str } from "effect"
import {
	click,
	Command,
	expect as expectView,
	given,
	label,
	Mount,
	role,
	scene,
	text,
	withViewInputs,
} from "foldkit/scene"
import { Lazy } from "foldkit/test"
import { describe, expect, test } from "vitest"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { PageOutMessage, type PageContext } from "../../contract"
import { AppRoute, hrefOf } from "../../../route"
import { FetchFacets, FetchFirstPage, FetchNextPage, MountPeekRows, WaitSpanSearchDebounce } from "./command"
import { Message } from "./message"
import type { Model, TraceRow, TracesFacets, TracesPage } from "./model"
import { allRows, contextChanged, init, routeChanged, update } from "./update"
import { view as pageView } from "./view"
import { VirtualizeTraces } from "./virtualize"

const orgId = Schema.decodeSync(OrgId)("org_acme")
const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }
const window = { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:00:00" }
const later = { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:05:00" }
const NOW = Date.parse("2026-10-01T12:00:00Z")

const pageUpdate = (model: Model, message: Message) => update(model, message, context)
const view = withViewInputs(pageView, { context })()
const names = (commands: ReadonlyArray<{ readonly name: string }> | undefined) =>
	Arr.map(commands ?? [], ({ name }) => name)

const trace = (traceId: string): TraceRow => ({
	traceId,
	spanId: `${traceId}-root`,
	isRootSpan: true,
	startTime: "2026-10-01 11:59:00",
	durationMs: 120,
	spanCount: 4,
	services: ["storefront"],
	rootSpanName: "GET /cart",
	rootName: "GET /cart",
	rootKind: "Server",
	rootAttributes: {},
	httpStatusCode: 200,
	hasError: false,
})

const page = (count: number, scannedCount = count): TracesPage => ({
	rows: Array.from({ length: count }, (_, i) => trace(`trace${Str.padStart(4, "0")(String(i))}`)),
	scannedCount,
	hiddenCount: 0,
})

const facets: TracesFacets = {
	services: [{ name: "storefront", count: 10 }],
	spanNames: [],
	httpMethods: [],
	httpStatusCodes: [],
	deploymentEnvs: [{ name: "production", count: 10 }],
	namespaces: [],
	errorCount: 2,
	durationStats: { minDurationMs: 1, maxDurationMs: 900, p50DurationMs: 40, p95DurationMs: 350 },
}

const windowed = (search = {}): Model =>
	pageUpdate(
		init({ search }, context).model,
		Message.CompletedResolveWindow({ window, nowMs: NOW, mode: "Load", timeZone: "UTC" }),
	).model

const loaded = (first: TracesPage): Model => {
	const base = windowed()
	return Arr.reduce(
		[
			Message.CompletedFetchFacets({ key: base.facets.key ?? "", result: Result.succeed(facets) }),
			Message.CompletedFetchFirstPage({ key: base.firstPage.key ?? "", result: Result.succeed(first) }),
		],
		base,
		(model, message) => pageUpdate(model, message).model,
	)
}

const withPresence = (model: Model, status: "present" | "absent"): Model =>
	pageUpdate(
		model,
		Message.CompletedLoadSignalPresence({
			result: Result.succeed({ traces: { status, lastSeenMs: null } }),
		}),
	).model

const windowOver = (from: number, to: number) =>
	Message.ChangedVirtualWindow({
		rows: Array.from({ length: to - from }, (_, i) => ({
			index: from + i,
			start: (from + i) * 44,
			end: (from + i + 1) * 44,
		})),
		totalSize: 100 * 44,
	})

describe("traces list", () => {
	test("entry resolves the window, then asks for the facets and the first page", () => {
		expect(names(init({ search: {} }, context).commands)).toContain("ResolveTracesWindow")
		const resolved = pageUpdate(
			init({ search: {} }, context).model,
			Message.CompletedResolveWindow({ window, nowMs: NOW, mode: "Load", timeZone: "UTC" }),
		)
		expect(names(resolved.commands)).toEqual(
			expect.arrayContaining([FetchFacets.name, FetchFirstPage.name]),
		)
	})

	test("a first page for a superseded window is dropped", () => {
		const first = windowed()
		const second = pageUpdate(
			first,
			Message.CompletedResolveWindow({ window: later, nowMs: NOW, mode: "Load", timeZone: "UTC" }),
		)
		const late = pageUpdate(
			second.model,
			Message.CompletedFetchFirstPage({
				key: first.firstPage.key ?? "",
				result: Result.succeed(page(3)),
			}),
		)
		expect(allRows(late.model)).toEqual([])
	})

	test("the window nearing the end of a full page asks for the next one, once", () => {
		const model = loaded(page(100))
		const quiet = pageUpdate(model, windowOver(0, 30))
		expect(names(quiet.commands)).toEqual([])
		const near = pageUpdate(quiet.model, windowOver(60, 85))
		expect(names(near.commands)).toEqual([FetchNextPage.name])
		const again = pageUpdate(near.model, windowOver(61, 86))
		expect(names(again.commands)).toEqual([])
	})

	test("Reload refreshes the list, not the facets; a revisited filter answers from its cached page", () => {
		const model = loaded(page(3))
		const reloaded = pageUpdate(
			model,
			Message.CompletedResolveWindow({ window, nowMs: NOW, mode: "Refresh", timeZone: "UTC" }),
		)
		expect(names(reloaded.commands)).toEqual([FetchFirstPage.name])
		const filtered = routeChanged(model, { search: { hasError: true } }, context).model
		const away = pageUpdate(
			filtered,
			Message.CompletedResolveWindow({ window, nowMs: NOW, mode: "Load", timeZone: "UTC" }),
		)
		const back = routeChanged(away.model, { search: {} }, context).model
		const returned = pageUpdate(
			back,
			Message.CompletedResolveWindow({ window, nowMs: NOW, mode: "Load", timeZone: "UTC" }),
		)
		expect(names(returned.commands)).toEqual([])
		expect(allRows(returned.model)).toHaveLength(3)
	})

	test("after a Reload a filter reads under the kept window; only a new preset re-resolves", () => {
		const reloaded = pageUpdate(loaded(page(3)), Message.ClickedReload()).model
		const filtered = routeChanged(reloaded, { search: { hasError: true } }, context)
		expect(names(filtered.commands)).toEqual([FetchFirstPage.name])
		expect(filtered.model.window).toEqual(window)
		const moved = routeChanged(filtered.model, { search: { hasError: true, timePreset: "1h" } }, context)
		expect(Arr.map(moved.commands ?? [], ({ name, args }) => [name, args?.["mode"]])).toEqual([
			["ResolveTracesWindow", "Refresh"],
		])
	})

	test("a short first page has no next page, and a failed next page waits for its retry", () => {
		expect(names(pageUpdate(loaded(page(40)), windowOver(20, 40)).commands)).toEqual([])
		const asked = pageUpdate(loaded(page(100)), windowOver(70, 95)).model
		const failed = pageUpdate(
			asked,
			Message.CompletedFetchNextPage({
				key: asked.pagination.key ?? "",
				generation: asked.pagination.generation,
				offset: 100,
				result: Result.fail(toLoadFailure("injected")),
			}),
		)
		// The list stops asking on its own, and the footer's retry asks for the same page again.
		expect(failed.model.pagination.isFailed).toBe(true)
		expect(names(pageUpdate(failed.model, windowOver(70, 96)).commands)).toEqual([])
		const retried = pageUpdate(failed.model, Message.ClickedRetryNextPage())
		expect(names(retried.commands)).toEqual([FetchNextPage.name])
		expect(retried.model.pagination).toMatchObject({ isFailed: false, isFetching: true })
	})

	test("paging stops at the API's deepest offset even when hidden noise keeps the shown rows few", () => {
		// Ten traces shown from each hundred read: the offset reaches the cap long before the rows do.
		const sparse = (pageIndex: number): TracesPage => ({
			rows: Array.from({ length: 10 }, (_, i) => trace(`p${pageIndex}-${i}`)),
			scannedCount: 100,
			hiddenCount: 90,
		})
		type Asked = ReturnType<typeof pageUpdate>["commands"]
		const nextOffsetOf = (commands: Asked): number | null => {
			const [command] = commands ?? []
			return command?.name === FetchNextPage.name &&
				command.args !== undefined &&
				"offset" in command.args
				? Number(command.args.offset)
				: null
		}
		type State = { model: Model; asked: Asked; offsets: ReadonlyArray<number> }
		// An appended page that leaves the view near the end asks for the next one itself.
		const step = (state: State, pageIndex: number): State => {
			const near =
				nextOffsetOf(state.asked) === null
					? pageUpdate(state.model, windowOver(0, allRows(state.model).length))
					: { model: state.model, commands: state.asked }
			const offset = nextOffsetOf(near.commands)
			if (offset === null) return { ...state, model: near.model, asked: [] }
			const answered = pageUpdate(
				near.model,
				Message.CompletedFetchNextPage({
					key: near.model.pagination.key ?? "",
					generation: near.model.pagination.generation,
					offset,
					result: Result.succeed(sparse(pageIndex)),
				}),
			)
			return { model: answered.model, asked: answered.commands, offsets: [...state.offsets, offset] }
		}
		const initial: State = { model: loaded(sparse(0)), asked: [], offsets: [] }
		const { model, offsets } = Arr.reduce(Arr.range(1, 25), initial, step)
		expect(Arr.last(offsets)).toEqual(Option.some(MAX_TRACES_LIST_OFFSET))
		expect(Arr.every(offsets, (offset) => offset <= MAX_TRACES_LIST_OFFSET)).toBe(true)
		expect(allRows(model)).toHaveLength(10 + offsets.length * 10)
		expect(nextOffsetOf(pageUpdate(model, windowOver(0, allRows(model).length)).commands)).toBeNull()
		// The footer says the list was cut short, not that these are all the traces.
		const shown = allRows(model).length
		scene(
			{ update: pageUpdate, view },
			given(model),
			Mount.resolve(VirtualizeTraces, windowOver(0, shown)),
			Mount.resolve(MountPeekRows, Message.ClickedPeekRow({ index: 999 })),
			expectView(text(`Showing first ${shown} traces, narrow the filters to see more`)).toExist(),
		)
	})

	test("a next page answers only its own request: filter A, B, then A again appends page 2 once", () => {
		const resolved = (model: Model) =>
			pageUpdate(
				model,
				Message.CompletedResolveWindow({ window, nowMs: NOW, mode: "Load", timeZone: "UTC" }),
			).model
		const first = pageUpdate(loaded(page(100)), windowOver(70, 95))
		const [stale] = first.commands ?? []
		const away = resolved(routeChanged(first.model, { search: { hasError: true } }, context).model)
		const back = resolved(routeChanged(away, { search: {} }, context).model)
		const second = pageUpdate(back, windowOver(70, 95))
		const [current] = second.commands ?? []
		expect(names(second.commands)).toEqual([FetchNextPage.name])
		const answer = (command: typeof current) => {
			const args =
				command?.args !== undefined && "generation" in command.args
					? command.args
					: { generation: -1 }
			return Message.CompletedFetchNextPage({
				key: second.model.pagination.key ?? "",
				generation: Number(args.generation),
				offset: 100,
				result: Result.succeed(page(100)),
			})
		}
		const dropped = pageUpdate(second.model, answer(stale)).model
		expect(allRows(dropped)).toHaveLength(100)
		const appended = pageUpdate(dropped, answer(current)).model
		expect(allRows(appended)).toHaveLength(200)
		expect(allRows(pageUpdate(appended, answer(current)).model)).toHaveLength(200)
	})

	test("a failed next page says so in the footer, and Try again loads it", () => {
		const asked = pageUpdate(loaded(page(100)), windowOver(70, 95)).model
		const answer = (result: Result.Result<TracesPage, ReturnType<typeof toLoadFailure>>) =>
			Message.CompletedFetchNextPage({
				key: asked.pagination.key ?? "",
				generation: asked.pagination.generation,
				offset: 100,
				result,
			})
		scene(
			{ update: pageUpdate, view },
			given(pageUpdate(asked, answer(Result.fail(toLoadFailure("injected")))).model),
			Mount.resolve(VirtualizeTraces, windowOver(70, 95)),
			Mount.resolve(MountPeekRows, Message.ClickedPeekRow({ index: 999 })),
			expectView(text("Couldn't load more traces")).toExist(),
			click(role("button", { name: "Try again" })),
			Command.resolve(FetchNextPage, answer(Result.succeed(page(3)))),
			expectView(text("Couldn't load more traces")).not.toExist(),
			expectView(text("103 traces")).toExist(),
		)
	})

	test("loaded rows render in the window with the footer tally", () => {
		scene(
			{ update: pageUpdate, view },
			given(pageUpdate(loaded(page(3)), windowOver(0, 3)).model),
			Mount.resolve(VirtualizeTraces, windowOver(0, 3)),
			Mount.resolve(MountPeekRows, Message.ClickedPeekRow({ index: 99 })),
			expectView(role("table", { name: "Traces" })).toExist(),
			expectView(role("link", { name: "trace000" })).toHaveAttr(
				"href",
				"/traces/trace0000?t=2026-10-01+11%3A59%3A00",
			),
			expectView(text("3 traces")).toExist(),
		)
	})

	test("a new time zone re-resolves the window; a new pin re-requests the same one", () => {
		const model = loaded(page(3))
		const zoned = contextChanged(model, { ...context, timeZone: "Asia/Tokyo" })
		expect(names(zoned.commands)).toEqual(["ResolveTracesWindow"])
		const pinned = contextChanged(model, { ...context, pinnedNamespace: "shop" })
		expect(names(pinned.commands)).not.toContain("ResolveTracesWindow")
		expect(names(pinned.commands)).toContain(FetchFirstPage.name)
	})

	test("the Duration header sorts descending first, then flips", () => {
		const model = loaded(page(3))
		expect(pageUpdate(model, Message.ClickedSort({ key: "durationMs" })).outMessage).toEqual(
			PageOutMessage.RequestedNavigation({
				url: "/traces?sortBy=durationMs&sortDir=desc",
				isReplace: false,
			}),
		)
	})

	test("an empty org shows a skeleton until presence is known, never the 'No traces found' copy", () => {
		expect(names(init({ search: {} }, context).commands)).toContain("LoadTracesSignalPresence")
		scene(
			{ update: pageUpdate, view },
			given(loaded(page(0))),
			expectView(text("No traces found")).not.toExist(),
			expectView(label("Loading")).toExist(),
		)
		scene(
			{ update: pageUpdate, view },
			given(withPresence(loaded(page(0)), "absent")),
			expectView(text("No traces yet")).toExist(),
		)
	})

	test("a workspace that never sent traces sees setup before the list answers", () => {
		scene(
			{ update: pageUpdate, view },
			given(withPresence(windowed(), "absent")),
			expectView(text("No traces yet")).toExist(),
		)
	})
})

describe("traces span name search", () => {
	const tracesHref = (search: Parameters<typeof AppRoute.Traces>[0]["search"]) =>
		hrefOf(AppRoute.Traces({ search }))

	test("typed text reaches the URL as a contains match on the root span name after the pause", () => {
		const typed = pageUpdate(loaded(page(3)), Message.ChangedSpanSearch({ text: " checkout " }))
		expect(names(typed.commands)).toEqual([WaitSpanSearchDebounce.name])
		expect(typed.outMessage).toBeUndefined()
		const elapsed = pageUpdate(
			typed.model,
			Message.ElapsedSpanSearchDebounce({ version: typed.model.spanSearch.version }),
		)
		expect(elapsed.outMessage).toEqual(
			PageOutMessage.RequestedNavigation({
				url: tracesHref({ spanNames: ["checkout"], spanNameMatchMode: "contains" }),
				isReplace: true,
			}),
		)
	})

	test("a pause from an earlier keystroke sends nothing", () => {
		const first = pageUpdate(loaded(page(3)), Message.ChangedSpanSearch({ text: "check" }))
		const second = pageUpdate(first.model, Message.ChangedSpanSearch({ text: "checkout" }))
		const stale = pageUpdate(
			second.model,
			Message.ElapsedSpanSearchDebounce({ version: first.model.spanSearch.version }),
		)
		expect(stale.outMessage).toBeUndefined()
	})

	test("the URL echo of sent text keeps what was typed since; another URL replaces it", () => {
		const typed = pageUpdate(loaded(page(3)), Message.ChangedSpanSearch({ text: "check" }))
		const sent = pageUpdate(
			typed.model,
			Message.ElapsedSpanSearchDebounce({ version: typed.model.spanSearch.version }),
		)
		const more = pageUpdate(sent.model, Message.ChangedSpanSearch({ text: "checkout" })).model
		const echoed = routeChanged(
			more,
			{ search: { spanNames: ["check"], spanNameMatchMode: "contains" } },
			context,
		)
		expect(echoed.model.spanSearch.text).toBe("checkout")
		const cleared = routeChanged(echoed.model, { search: {} }, context)
		expect(cleared.model.spanSearch.text).toBe("")
	})

	test("the box shows the URL's search and a contains chip", () => {
		scene(
			{ update: pageUpdate, view },
			given(windowed({ spanNames: ["checkout"], spanNameMatchMode: "contains" })),
			expectView(role("textbox", { name: "Search span names" })).toHaveValue("checkout"),
			expectView(text("contains")).toExist(),
		)
	})

	test("a rail pick inside the pause cancels the typed text instead of being undone by it", () => {
		const typed = pageUpdate(loaded(page(3)), Message.ChangedSpanSearch({ text: "checkout" }))
		const picked = routeChanged(typed.model, { search: { spanNames: ["GET /cart"] } }, context)
		expect(picked.model.spanSearch.text).toBe("")
		const late = pageUpdate(
			picked.model,
			Message.ElapsedSpanSearchDebounce({ version: typed.model.spanSearch.version }),
		)
		expect(late.outMessage).toBeUndefined()
	})

	test("a pause pending across another filter applies over it", () => {
		const typed = pageUpdate(loaded(page(3)), Message.ChangedSpanSearch({ text: "checkout" }))
		const errored = routeChanged(typed.model, { search: { hasError: true } }, context)
		const elapsed = pageUpdate(
			errored.model,
			Message.ElapsedSpanSearchDebounce({ version: errored.model.spanSearch.version }),
		)
		expect(elapsed.outMessage).toEqual(
			PageOutMessage.RequestedNavigation({
				url: tracesHref({ hasError: true, spanNames: ["checkout"], spanNameMatchMode: "contains" }),
				isReplace: true,
			}),
		)
	})

	test("excluding a root span keeps the typed search", () => {
		const model = windowed({ spanNames: ["checkout"], spanNameMatchMode: "contains" })
		expect(
			pageUpdate(model, Message.ClickedExcludeFacetOption({ facet: "spanNames", name: "GET /health" }))
				.outMessage,
		).toEqual(
			PageOutMessage.RequestedNavigation({
				url: tracesHref({
					spanNames: ["checkout"],
					spanNameMatchMode: "contains",
					excludedSpanNames: ["GET /health"],
				}),
				isReplace: false,
			}),
		)
	})

	test("picking a root span in the rail replaces the typed search with an exact match", () => {
		const model = windowed({ spanNames: ["checkout"], spanNameMatchMode: "contains" })
		expect(
			pageUpdate(model, Message.ToggledFacetOption({ facet: "spanNames", name: "GET /cart" }))
				.outMessage,
		).toEqual(
			PageOutMessage.RequestedNavigation({
				url: tracesHref({ spanNames: ["GET /cart"] }),
				isReplace: false,
			}),
		)
	})
})

describe("traces list lazy sections", () => {
	test("a scrolled, loaded list reuses its rail, actions, chips and rows on an unchanged render", () => {
		Lazy.expectAllReused({ view, model: pageUpdate(loaded(page(100)), windowOver(10, 40)).model })
	})
})

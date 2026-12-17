// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// `/traces`' behaviour, ported from the Foldkit page's scene tests: the reads under the window,
// paging, sorting, the empty states, the span name search, the peek sheet and the advanced filter.
// What Foldkit tested of its own request bookkeeping (superseded keys, a page cache) is the
// query cache's now.
import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import { componentHtml } from "@maple/views/testing/render"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Navigate, PinNamespace } from "../../app-requests"
import { RefreshTraces, type TracesPage } from "../../queries/traces"
import {
	EMPTY_FACETS,
	EMPTY_PAGE,
	FIXTURE_FACETS,
	FIXTURE_FAILURE,
	FIXTURE_NOW,
	FIXTURE_PAGE,
	FIXTURE_WEEK_WINDOW,
	FIXTURE_WINDOW,
	fixtureRow,
	tracesListFixtureLayer,
	tracesListFixtureProps,
} from "./fixtures"
import type { Search } from "./list-derive"
import { withClause, withSpanSearch } from "./list-edits"
import {
	CompleteReloadSpin,
	TracesListMessage,
	TracesListPageNoDeps,
	WaitSpanCountDebounce,
} from "./TracesListPage"
import { DESKTOP_MEDIA } from "../../context"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

type Steps = Story.Steps<typeof TracesListPageNoDeps>

const MOBILE = { ...DESKTOP_MEDIA, isMobile: true, isBelowSm: true, isBelowLg: true }

/** The page entered on `search`; the window and presence stay out unless a test answers them. */
const entered = (search: Search, pin: string | null = null, media = DESKTOP_MEDIA) =>
	Effect.gen(function* () {
		const s = yield* Story.make(TracesListPageNoDeps, tracesListFixtureProps(search, pin, media))
		s.resolve(ReadRememberedFilterSections, {}).keepPending("window").keepPending("presence")
		return s
	})

/** The window answered: the facets and the list start under it. */
const windowed = (s: Steps) =>
	s
		.loaded("window", { window: FIXTURE_WINDOW, nowMs: FIXTURE_NOW })
		.keepPending("facets")
		.keepPending("list")

/** The window, the facets and one page answered. */
const listed = (s: Steps, pages: ReadonlyArray<TracesPage> = [FIXTURE_PAGE]) =>
	windowed(s).loaded("facets", FIXTURE_FACETS).loaded("list", pages)

const QueryArgs = Schema.UndefinedOr(Schema.Record(Schema.String, Schema.Unknown))

/** A query's current args by name; `undefined` while it reads nothing. */
const argsOf = (s: Steps, name: string) =>
	Schema.decodeUnknownSync(QueryArgs)(
		Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args,
	)

const ListArgs = Schema.Struct({ search: Schema.Record(Schema.String, Schema.Unknown) })

/** The search the list query is asked with. */
const sentSearchOf = (s: Steps) => Schema.decodeUnknownSync(ListArgs)(argsOf(s, "list")).search

/** The pending navigation's URL path, search and whether it replaces; the Navigate is resolved. */
const navigated = (s: Steps) => {
	const args = Option.getOrUndefined(Arr.findFirst(s.pending, (run) => run.command.name === Navigate.key))
		?.command.args
	s.resolve(Navigate, Component.noop)
	const url = typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
	const isReplace =
		typeof args === "object" && args !== null && "isReplace" in args && args.isReplace === true
	const parsed = new URL(url, "https://app.test")
	return { path: parsed.pathname, params: parsed.searchParams, isReplace }
}

const listParam = (params: URLSearchParams, name: string): ReadonlyArray<string> | null => {
	const raw = params.get(name)
	return raw === null ? null : Schema.decodeSync(Schema.fromJsonString(Schema.Array(Schema.String)))(raw)
}

const searchOf = (s: Steps) => {
	const args = argsOf(s, "list")
	return typeof args?.["search"] === "object" ? args["search"] : undefined
}

describe("traces list", () => {
	it("entry resolves the window from the URL, then asks for the facets and the first page under it", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({})
				assert.deepStrictEqual(argsOf(s, "window"), {
					startTime: undefined,
					endTime: undefined,
					preset: "12h",
					timeZone: "UTC",
					refreshVersion: 0,
				})
				assert.isUndefined(argsOf(s, "list"))
				windowed(s)
				assert.deepStrictEqual(argsOf(s, "facets"), { orgId: "org_parity", window: FIXTURE_WINDOW })
				assert.deepInclude(argsOf(s, "list"), {
					orgId: "org_parity",
					window: FIXTURE_WINDOW,
					pinnedNamespace: null,
				})
			}),
		))

	it("the org namespace pin rides on the list request", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ namespaces: ["other"] }, "shop")
				s.loaded("window", { window: FIXTURE_WINDOW, nowMs: FIXTURE_NOW })
					.keepPending("facets")
					.keepPending("list")
				assert.deepInclude(argsOf(s, "list"), { pinnedNamespace: "shop" })
				// The trace index cannot apply the pin, so its root counts are not asked for.
				assert.isUndefined(argsOf(s, "rootCounts"))
			}),
		))

	it("the peek params never re-query the list", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ hasError: true })
				windowed(s)
				const before = searchOf(s)
				s.props((props) => ({
					...props,
					search: { ...props.search, peek: "abc", peekT: "2026-10-01 11:51:00" },
				}))
				assert.deepStrictEqual(searchOf(s), before)
			}),
		))

	it("Reload reads the window up to now and refreshes the list", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({})
				listed(s)
				s.send(TracesListMessage.ClickedReload()).expectHas(RefreshTraces)
				s.resolve(RefreshTraces, Component.noop).keepPending("window")
				assert.deepInclude(argsOf(s, "window"), { refreshVersion: 1 })
				s.resolve(CompleteReloadSpin, TracesListMessage.CompletedReloadSpin({ version: 1 }))
				assert.isFalse(s.current.model.isReloading)
			}),
		))

	it("the table nearing the end of a full page asks for the next one, once", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({})
				const full = {
					rows: Arr.map(Arr.range(1, 100), (i) => fixtureRow(i)),
					scannedCount: 100,
					hiddenCount: 0,
				}
				listed(s, [full])
				s.send(TracesListMessage.NearedListEnd())
				assert.deepStrictEqual(s.loadingMore, ["list"])
				s.loadedMore("list", { rows: [fixtureRow(101)], scannedCount: 1, hiddenCount: 0 })
				// The second page came back short: the list ends there.
				s.send(TracesListMessage.NearedListEnd())
				assert.deepStrictEqual(s.loadingMore, [])
			}),
		))

	it("a short first page has no next page", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({})
				listed(s)
				s.send(TracesListMessage.NearedListEnd()).expectNone()
				assert.deepStrictEqual(s.loadingMore, [])
			}),
		))

	it("the Duration header sorts descending first, then flips", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({})
				s.send(TracesListMessage.ClickedSort({ key: "durationMs" })).expectExact(Navigate)
				const first = navigated(s)
				assert.strictEqual(first.params.get("sortBy"), "durationMs")
				assert.strictEqual(first.params.get("sortDir"), "desc")
				s.props((props) => ({ ...props, search: { sortBy: "durationMs", sortDir: "desc" } }))
				s.send(TracesListMessage.ClickedSort({ key: "durationMs" }))
				assert.strictEqual(navigated(s).params.get("sortDir"), "asc")
			}),
		))

	it("Clear filters drops every filter and the where clause, keeping the window", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({
					services: ["checkout"],
					hasError: true,
					whereClause: "x",
					timePreset: "1h",
				})
				s.send(TracesListMessage.ClickedClearFilters()).expectExact(Navigate)
				const { params } = navigated(s)
				assert.isNull(params.get("services"))
				assert.isNull(params.get("hasError"))
				assert.isNull(params.get("whereClause"))
				assert.strictEqual(params.get("timePreset"), "1h")
			}),
		))
})

describe("traces list: span count and the root state", () => {
	it("the Spans header sorts by span count, descending first", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({})
				s.send(TracesListMessage.ClickedSort({ key: "spanCount" })).expectExact(Navigate)
				const { params } = navigated(s)
				assert.strictEqual(params.get("sortBy"), "spanCount")
				assert.strictEqual(params.get("sortDir"), "desc")
			}),
		))

	it("a typed span count range reaches the URL after the debounce, in place", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({})
				s.send(TracesListMessage.ChangedSpanCountDraft({ min: "1k", max: "" })).expectExact(
					WaitSpanCountDebounce,
				)
				s.resolve(WaitSpanCountDebounce, TracesListMessage.CompletedSpanCountDebounce({ version: 1 }))
				const { params, isReplace } = navigated(s)
				assert.strictEqual(params.get("minSpanCount"), "1000")
				assert.isNull(params.get("maxSpanCount"))
				assert.isTrue(isReplace)
			}),
		))

	it("an applied range swaps a reversed pair and drops a bound under one span", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({})
				s.send(TracesListMessage.AppliedSpanCountRange({ min: 500, max: 20 }))
				const reversed = navigated(s).params
				assert.strictEqual(reversed.get("minSpanCount"), "20")
				assert.strictEqual(reversed.get("maxSpanCount"), "500")
				s.send(TracesListMessage.AppliedSpanCountRange({ min: 0, max: undefined }))
				assert.isNull(navigated(s).params.get("minSpanCount"))
			}),
		))

	it("Missing root span keeps the services and drops what a trace with no root cannot be filtered on", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({
					services: ["checkout"],
					hasError: true,
					spanNames: ["GET /cart"],
					minSpanCount: 10,
					sortBy: "durationMs",
					sortDir: "desc",
				})
				s.send(TracesListMessage.ToggledMissingRoot()).expectExact(Navigate)
				const { params } = navigated(s)
				assert.strictEqual(params.get("root"), "missing")
				assert.deepStrictEqual(listParam(params, "services"), ["checkout"])
				assert.strictEqual(params.get("minSpanCount"), "10")
				assert.isNull(params.get("hasError"))
				assert.isNull(params.get("spanNames"))
				// The trace index holds no duration to sort by.
				assert.isNull(params.get("sortBy"))

				s.props((props) => ({ ...props, search: { services: ["checkout"], root: "missing" } }))
				s.send(TracesListMessage.ToggledMissingRoot())
				assert.isNull(navigated(s).params.get("root"))
			}),
		))

	it("the root counts are not read on an ordinary view: a root filter or empty facets ask for them", () =>
		story(
			Effect.gen(function* () {
				const asked = { orgId: "org_parity", window: FIXTURE_WINDOW }
				// The read groups every trace of the window, so the default view leaves it alone.
				const plain = yield* entered({})
				windowed(plain)
				assert.isUndefined(argsOf(plain, "rootCounts"))
				plain.loaded("facets", FIXTURE_FACETS)
				assert.isUndefined(argsOf(plain, "rootCounts"))

				const rootless = yield* entered({ root: "missing" })
				windowed(rootless).keepPending("rootCounts")
				assert.deepStrictEqual(argsOf(rootless, "rootCounts"), asked)

				// Facets with no service: the window may hold only traces with no root.
				const empty = yield* entered({})
				windowed(empty)
				empty.loaded("facets", EMPTY_FACETS).keepPending("rootCounts")
				assert.deepStrictEqual(argsOf(empty, "rootCounts"), asked)

				const spans = yield* entered({ rootOnly: false, root: "missing" })
				spans
					.loaded("window", { window: FIXTURE_WINDOW, nowMs: FIXTURE_NOW })
					.keepPending("facets")
					.keepPending("list")
				assert.isUndefined(argsOf(spans, "rootCounts"))
			}),
		))

	it("an index search over more than a day reads nothing and offers the last 24 hours", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ root: "missing", timePreset: "7d" })
				s.loaded("window", { window: FIXTURE_WEEK_WINDOW, nowMs: FIXTURE_NOW }).keepPending("facets")
				assert.isUndefined(argsOf(s, "list"))
				assert.isUndefined(argsOf(s, "rootCounts"))
				s.send(TracesListMessage.ClickedNarrowToDay()).expectExact(Navigate)
				const { params } = navigated(s)
				assert.strictEqual(params.get("timePreset"), "24h")
				assert.strictEqual(params.get("root"), "missing")
			}),
		))

	it("a root filter under the namespace pin asks for no list, and the notice's action clears the pin", () =>
		story(
			Effect.gen(function* () {
				const missing = yield* entered({ root: "missing" }, "shop")
				missing.loaded("window", { window: FIXTURE_WINDOW, nowMs: FIXTURE_NOW }).keepPending("facets")
				// The engine refuses a namespace beside a root filter: neither goes out, nor is dropped.
				assert.isUndefined(argsOf(missing, "list"))
				missing.send(TracesListMessage.ClickedClearNamespacePin()).expectExact(PinNamespace)
				missing.resolve(PinNamespace, Component.noop)

				const any = yield* entered({ root: "any" }, "shop")
				any.loaded("window", { window: FIXTURE_WINDOW, nowMs: FIXTURE_NOW }).keepPending("facets")
				assert.isUndefined(argsOf(any, "list"))

				// Without the pin the same search lists, and so does the pin without the root filter.
				const unpinned = yield* entered({ root: "missing" })
				windowed(unpinned).keepPending("rootCounts")
				assert.deepInclude(argsOf(unpinned, "list"), { pinnedNamespace: null })
				const pinned = yield* entered({}, "shop")
				pinned
					.loaded("window", { window: FIXTURE_WINDOW, nowMs: FIXTURE_NOW })
					.keepPending("facets")
					.keepPending("list")
				assert.deepInclude(argsOf(pinned, "list"), { pinnedNamespace: "shop" })
			}),
		))

	it("a pasted duration sort beside a span count bound is not sent: the list keeps its default order", () =>
		story(
			Effect.gen(function* () {
				const pasted = yield* entered({ sortBy: "durationMs", sortDir: "asc", minSpanCount: 10 })
				windowed(pasted)
				const sent = sentSearchOf(pasted)
				assert.strictEqual(sent.minSpanCount, 10)
				assert.isUndefined(sent.sortBy)
				assert.isUndefined(sent.sortDir)

				// Without a bound the same sort goes out.
				const plain = yield* entered({ sortBy: "durationMs", sortDir: "asc" })
				windowed(plain)
				assert.strictEqual(sentSearchOf(plain).sortBy, "durationMs")
			}),
		))

	it("a span search or a where clause over the missing-root list leaves it: no root span is there to match", () => {
		const rootless: Search = { root: "missing", services: ["checkout"] }
		const searched = withSpanSearch(rootless, "retry")
		assert.isUndefined(searched.root)
		assert.deepStrictEqual(searched.spanNames, ["retry"])
		assert.deepStrictEqual(searched.services, ["checkout"])
		// Clearing the text is no filter: the list stays where it is.
		assert.strictEqual(withSpanSearch(rootless, "  ").root, "missing")

		const filtered = withClause(rootless, "has_error = true")
		assert.isUndefined(filtered.root)
		assert.strictEqual(filtered.hasError, true)
		// A clause that names services alone still applies to traces with no root.
		assert.strictEqual(withClause(rootless, 'service.name = "checkout"').root, "missing")
		assert.strictEqual(withClause(rootless, "").root, "missing")
	})

	it("leaving the root-only list drops the filters only the trace index answers", () =>
		story(
			Effect.gen(function* () {
				const missing = yield* entered({ root: "missing", services: ["checkout"] })
				missing.send(TracesListMessage.ToggledRootOnly())
				const perSpan = navigated(missing).params
				assert.strictEqual(perSpan.get("rootOnly"), "false")
				assert.isNull(perSpan.get("root"))
				assert.strictEqual(perSpan.get("services"), '["checkout"]')

				const bounded = yield* entered({ minSpanCount: 10, sortBy: "spanCount", sortDir: "desc" })
				bounded.send(TracesListMessage.ToggledRootOnly())
				const plain = navigated(bounded).params
				assert.isNull(plain.get("minSpanCount"))
				assert.isNull(plain.get("sortBy"))

				// Back to the root-only list: nothing comes back with it.
				const back = yield* entered({ rootOnly: false, sortBy: "durationMs", sortDir: "asc" })
				back.send(TracesListMessage.ToggledRootOnly())
				const rooted = navigated(back).params
				assert.isNull(rooted.get("rootOnly"))
				assert.strictEqual(rooted.get("sortBy"), "durationMs")
			}),
		))

	it("setting a span count bound drops a duration sort, which the trace index cannot answer", () =>
		story(
			Effect.gen(function* () {
				const sorted: Search = { sortBy: "durationMs", sortDir: "desc" }
				const s = yield* entered(sorted)
				s.send(TracesListMessage.AppliedSpanCountRange({ min: 10, max: undefined }))
				const applied = navigated(s).params
				assert.strictEqual(applied.get("minSpanCount"), "10")
				assert.isNull(applied.get("sortBy"))
				assert.isNull(applied.get("sortDir"))

				// The typed range commits the same way.
				const typing = yield* entered(sorted)
				typing.send(TracesListMessage.ChangedSpanCountDraft({ min: "", max: "500" }))
				typing.resolve(
					WaitSpanCountDebounce,
					TracesListMessage.CompletedSpanCountDebounce({ version: 1 }),
				)
				const typed = navigated(typing).params
				assert.strictEqual(typed.get("maxSpanCount"), "500")
				assert.isNull(typed.get("sortBy"))

				// No bound, no index read: the duration sort stays, as does a span count sort beside a bound.
				s.props((props) => ({ ...props, search: { ...sorted, minSpanCount: 10 } }))
				s.send(TracesListMessage.AppliedSpanCountRange({ min: undefined, max: undefined }))
				const cleared = navigated(s).params
				assert.isNull(cleared.get("minSpanCount"))
				assert.strictEqual(cleared.get("sortBy"), "durationMs")
				s.props((props) => ({ ...props, search: { sortBy: "spanCount", sortDir: "desc" } }))
				s.send(TracesListMessage.AppliedSpanCountRange({ min: 10, max: undefined }))
				assert.strictEqual(navigated(s).params.get("sortBy"), "spanCount")
			}),
		))

	it("the Duration header asks for nothing while a span count bound or a root filter is on", () =>
		story(
			Effect.gen(function* () {
				const bounded = yield* entered({ minSpanCount: 10 })
				bounded.send(TracesListMessage.ClickedSort({ key: "durationMs" })).expectNone()
				const capped = yield* entered({ maxSpanCount: 500 })
				capped.send(TracesListMessage.ClickedSort({ key: "durationMs" })).expectNone()
				const rootless = yield* entered({ root: "missing" })
				rootless.send(TracesListMessage.ClickedSort({ key: "durationMs" })).expectNone()

				// The index can sort by span count, and the per-span list sends no bound at all.
				bounded.send(TracesListMessage.ClickedSort({ key: "spanCount" })).expectExact(Navigate)
				assert.strictEqual(navigated(bounded).params.get("sortBy"), "spanCount")
				const spans = yield* entered({ rootOnly: false, minSpanCount: 10 })
				spans.send(TracesListMessage.ClickedSort({ key: "durationMs" })).expectExact(Navigate)
				assert.strictEqual(navigated(spans).params.get("sortBy"), "durationMs")
			}),
		))

	it("a week with no index search still lists, without the root counts", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ timePreset: "7d" })
				s.loaded("window", { window: FIXTURE_WEEK_WINDOW, nowMs: FIXTURE_NOW })
					.keepPending("facets")
					.keepPending("list")
				assert.deepInclude(argsOf(s, "list"), { window: FIXTURE_WEEK_WINDOW })
				assert.isUndefined(argsOf(s, "rootCounts"))
			}),
		))
})

describe("traces list: the span name search", () => {
	it("the box's committed text reaches the URL as a contains match on the root span name, in place", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ whereClause: 'service.name = "a"', hasError: true })
				s.send(TracesListMessage.CommittedSpanSearch({ text: "checkout" })).expectHas(Navigate)
				const { params, isReplace } = navigated(s)
				assert.deepStrictEqual(listParam(params, "spanNames"), ["checkout"])
				assert.strictEqual(params.get("spanNameMatchMode"), "contains")
				// The other filters stay; the clause no longer says what the list shows.
				assert.strictEqual(params.get("hasError"), "true")
				assert.isNull(params.get("whereClause"))
				assert.isTrue(isReplace)
			}),
		))

	it("committed text the URL already holds sends nothing", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ spanNames: ["check"], spanNameMatchMode: "contains" })
				s.send(TracesListMessage.CommittedSpanSearch({ text: " check " })).expectNone()
				assert.isFalse(Arr.some(s.pending, (run) => run.command.name === Navigate.key))
			}),
		))

	it("picking a root span in the rail replaces the typed search with an exact match; excluding keeps it", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ spanNames: ["check"], spanNameMatchMode: "contains" })
				s.send(TracesListMessage.ToggledFacetOption({ facet: "spanNames", name: "GET /cart" }))
				const picked = navigated(s)
				assert.deepStrictEqual(listParam(picked.params, "spanNames"), ["GET /cart"])
				assert.isNull(picked.params.get("spanNameMatchMode"))
				s.send(TracesListMessage.ClickedExcludeFacetOption({ facet: "spanNames", name: "GET /cart" }))
				const excluded = navigated(s)
				assert.deepStrictEqual(listParam(excluded.params, "spanNames"), ["check"])
				assert.strictEqual(excluded.params.get("spanNameMatchMode"), "contains")
			}),
		))
})

describe("traces list: the peek sheet", () => {
	it("a plain row click writes the peek params and pushes", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ hasError: true })
				listed(s)
				const row = FIXTURE_PAGE.rows[1]
				s.send(TracesListMessage.ClickedPeekRow({ index: 1 }))
				const { params, isReplace } = navigated(s)
				assert.strictEqual(params.get("peek"), row?.traceId)
				assert.strictEqual(params.get("peekT"), row?.startTime)
				assert.strictEqual(params.get("hasError"), "true")
				assert.isFalse(isReplace)
			}),
		))

	it("j steps the peek to the next loaded row, replacing history; with no peek it moves the focus", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({})
				listed(s)
				s.send(TracesListMessage.PressedListKey({ key: "j" })).expectNone()
				assert.strictEqual(s.current.model.focusedIndex, 0)
				s.props((props) => ({ ...props, search: { peek: FIXTURE_PAGE.rows[0]?.traceId } }))
				s.send(TracesListMessage.PressedListKey({ key: "j" }))
				const { params, isReplace } = navigated(s)
				assert.strictEqual(params.get("peek"), FIXTURE_PAGE.rows[1]?.traceId)
				assert.isTrue(isReplace)
			}),
		))

	it("closing the sheet drops the peek params, replacing history", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ peek: "abc", peekT: "t", peekSpan: "s", hasError: true })
				s.send(TracesListMessage.RequestedClosePeek())
				const { params, isReplace } = navigated(s)
				assert.isNull(params.get("peek"))
				assert.isNull(params.get("peekSpan"))
				assert.strictEqual(params.get("hasError"), "true")
				assert.isTrue(isReplace)
			}),
		))

	it("a peekRow that is not loaded falls back to the trace's first row", () =>
		story(
			Effect.gen(function* () {
				const row = FIXTURE_PAGE.rows[2]
				const s = yield* entered({ peek: row?.traceId, peekRow: "not-loaded" })
				listed(s)
				s.send(TracesListMessage.PressedListKey({ key: "j" }))
				assert.strictEqual(navigated(s).params.get("peek"), FIXTURE_PAGE.rows[3]?.traceId)
			}),
		))

	it("a span picked in the sheet is written as peekSpan, in place", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ peek: "abc" })
				s.send(TracesListMessage.PeekSelectedSpan({ spanId: "0f5ad6f96a94c689" }))
				const { params, isReplace } = navigated(s)
				assert.strictEqual(params.get("peekSpan"), "0f5ad6f96a94c689")
				assert.isTrue(isReplace)
			}),
		))

	it("below md Enter opens the trace page and j moves the focus, even with a peek in the URL", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ peek: FIXTURE_PAGE.rows[0]?.traceId }, null, MOBILE)
				listed(s)
				s.send(TracesListMessage.PressedListKey({ key: "j" })).expectNone()
				s.send(TracesListMessage.PressedListKey({ key: "Enter" }))
				const { path, params } = navigated(s)
				assert.strictEqual(path, `/traces/${FIXTURE_PAGE.rows[0]?.traceId}`)
				assert.isNull(params.get("peek"))
			}),
		))
})

describe("traces list: the advanced filter", () => {
	it("F opens the dialog on the URL's clause; Apply writes the clause and the params it sets", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ whereClause: 'service.name = "a"' })
				listed(s)
				s.send(TracesListMessage.PressedListKey({ key: "f" }))
				// A trace's resource keys, not a log's: the two pages share the query.
				assert.deepStrictEqual(argsOf(s, "resourceKeys"), {
					orgId: "org_parity",
					window: FIXTURE_WINDOW,
					signal: "traces",
				})
				s.keepPending("attributeKeys").keepPending("resourceKeys")
				assert.isTrue(s.current.model.isAdvancedOpen)
				assert.strictEqual(s.current.model.advancedDraft, 'service.name = "a"')
				s.send(
					TracesListMessage.ChangedAdvancedDraft({
						value: 'service.name = "checkout" AND has_error = true',
					}),
				)
				s.send(TracesListMessage.SubmittedAdvanced())
				const { params } = navigated(s)
				assert.strictEqual(
					params.get("whereClause"),
					'service.name = "checkout" AND has_error = true',
				)
				assert.deepStrictEqual(listParam(params, "services"), ["checkout"])
				assert.strictEqual(params.get("hasError"), "true")
				assert.isFalse(s.current.model.isAdvancedOpen)
			}),
		))

	it("Clear drops the clause and every param it set", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({
					whereClause: 'service.name = "a"',
					services: ["a"],
					timePreset: "1h",
				})
				s.send(TracesListMessage.ClickedClearAdvanced())
				const { params } = navigated(s)
				assert.isNull(params.get("whereClause"))
				assert.isNull(params.get("services"))
				assert.strictEqual(params.get("timePreset"), "1h")
			}),
		))
})

describe("traces list: never sent", () => {
	it("the empty state leads with the setup prompt, then the way to set up by hand", async () => {
		const html = await componentHtml(
			TracesListPageNoDeps,
			tracesListFixtureProps({}),
			tracesListFixtureLayer({ list: "never", presence: "absent" }),
		)
		assert.include(html, "No traces yet")
		// The prompt's own reads are `setup-prompt.scene.test.ts`'s; here, that it is mounted, and first.
		assert.match(html, /data-slot="setup-prompt"[\s\S]*Set up tracing/)
	})

	it("an org that sends traces gets no prompt in a quiet window", async () => {
		const html = await componentHtml(
			TracesListPageNoDeps,
			tracesListFixtureProps({ services: ["nowhere"] }),
			tracesListFixtureLayer({ list: { ok: { ...FIXTURE_PAGE, rows: [] } } }),
		)
		assert.notInclude(html, 'data-slot="setup-prompt"')
	})
})

describe("traces list: drawn span count and root state", () => {
	const drawn = (search: Search, fixture: Parameters<typeof tracesListFixtureLayer>[0] = {}) =>
		componentHtml(TracesListPageNoDeps, tracesListFixtureProps(search), tracesListFixtureLayer(fixture))

	it("the rail offers the missing root filter and a span count range, and counts once the filter is on", async () => {
		const counts = { rootCounts: { ok: { stored: 5, missing: 41, unknown: 0 } } }
		const plain = await drawn({}, counts)
		assert.include(plain, "Missing root span")
		assert.include(plain, 'id="traces-spans-min"')
		// An ordinary view does not read the count, so it shows none.
		assert.notInclude(plain, ">41<")
		assert.include(await drawn({ root: "missing" }, counts), ">41<")
	})

	it("a failed root count leaves the filter without a number", async () => {
		const html = await drawn({ root: "missing" }, { rootCounts: { fail: FIXTURE_FAILURE } })
		assert.include(html, "Missing root span")
		assert.notInclude(html, "Couldn't load")
	})

	it("listing traces with no root keeps only the filters the trace index can apply", async () => {
		const html = await drawn({ root: "missing" })
		assert.include(html, "Missing root span")
		assert.include(html, "Service")
		assert.notInclude(html, "Has error")
		assert.notInclude(html, "Hide single-span noise")
	})

	it("the service counts are left out beside traces with no root: they count stored roots", async () => {
		// The fixture's facets count 8 storefront traces, every one with a stored root.
		assert.include(await drawn({}), 'title="8"')
		const rootless = await drawn({ root: "missing" })
		assert.include(rootless, "storefront")
		assert.notInclude(rootless, 'title="8"')
	})

	it("a window that holds only traces with no root still offers the missing root filter", async () => {
		// The facets read stored roots, so a window of rootless traces alone answers them empty.
		const onlyRootless = { facets: { ok: EMPTY_FACETS }, list: { ok: EMPTY_PAGE } }
		const counted = (missing: number) => ({
			...onlyRootless,
			rootCounts: { ok: { stored: 0, missing, unknown: 0 } },
		})
		const html = await drawn({}, counted(12))
		assert.include(html, "Missing root span")
		assert.include(html, ">12<")
		assert.notInclude(html, "Nothing to filter yet")
		// It is the one filter that reaches these traces: nothing else has a value to offer.
		assert.notInclude(html, "Has error")
		assert.notInclude(html, 'id="traces-spans-min"')

		const nothing = await drawn({}, counted(0))
		assert.include(nothing, "Nothing to filter yet")
		assert.notInclude(nothing, "Missing root span")
		// Turned on, the filter stays drawn whatever the count says, so it can be turned off.
		assert.include(await drawn({ root: "missing" }, counted(0)), "Missing root span")
	})

	it("a root filter under the namespace pin draws the notice in place of the table", async () => {
		const pinned = (search: Search, pin: string | null) =>
			componentHtml(TracesListPageNoDeps, tracesListFixtureProps(search, pin), tracesListFixtureLayer())
		const conflict = await pinned({ root: "missing" }, "shop")
		assert.include(conflict, "be narrowed to a pinned namespace")
		assert.include(conflict, "Clear namespace pin")
		assert.include(conflict, "shop")
		// No rows: the list was not asked for.
		assert.notInclude(conflict, FIXTURE_PAGE.rows[0]?.rootName ?? "GET /cart")
		assert.notInclude(await pinned({ root: "missing" }, null), "Clear namespace pin")
		assert.notInclude(await pinned({}, "shop"), "Clear namespace pin")
	})

	it("the Duration header is a sort button only while no span count bound or root filter is on", async () => {
		const sortable = /<th[^>]*><button[^>]*>Duration/
		assert.match(await drawn({}), sortable)
		assert.notMatch(await drawn({ minSpanCount: 10 }), sortable)
		assert.notMatch(await drawn({ maxSpanCount: 500 }), sortable)
		assert.notMatch(await drawn({ root: "missing" }), sortable)
		// The column itself stays, and the Spans header still sorts over the index.
		assert.match(await drawn({ minSpanCount: 10 }), /<th[^>]*>Duration/)
		assert.match(await drawn({ minSpanCount: 10 }), /<th[^>]*><button[^>]*>Spans/)
	})

	it("an index search over a week draws the notice in place of the table", async () => {
		const wide = await drawn({ root: "missing" }, { window: FIXTURE_WEEK_WINDOW })
		assert.include(wide, "Narrow the time range to one day")
		assert.include(wide, "Show the last 24 hours")
		const day = await drawn({ root: "missing" })
		assert.notInclude(day, "Narrow the time range to one day")
	})
})

describe("traces list: below md", () => {
	it("the URL's peek draws no sheet: a phone opens the trace page instead", async () => {
		const search = { peek: FIXTURE_PAGE.rows[0]?.traceId }
		const [desktop, phone] = await Promise.all([
			componentHtml(TracesListPageNoDeps, tracesListFixtureProps(search), tracesListFixtureLayer()),
			componentHtml(
				TracesListPageNoDeps,
				tracesListFixtureProps(search, null, MOBILE),
				tracesListFixtureLayer(),
			),
		])
		assert.include(desktop, 'data-slot="sheet-popup"')
		assert.notInclude(phone, 'data-slot="sheet-popup"')
	})
})

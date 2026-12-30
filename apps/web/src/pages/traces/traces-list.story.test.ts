// `/traces`' behaviour, ported from the Foldkit page's scene tests: the reads under the window,
// paging, sorting, the empty states, the span name search, the peek sheet and the advanced filter.
// What Foldkit tested of its own request bookkeeping (superseded keys, a page cache) is the
// query cache's now.
import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import { componentHtml } from "@maple/views/testing/render"
import { Array as Arr, Effect, Option, Record as Rec, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Navigate, PinNamespace } from "../../app-requests"
import { listInput, type TracesPage } from "../../queries/traces"
import {
	EMPTY_FACETS,
	EMPTY_PAGE,
	FIXTURE_FACETS,
	FIXTURE_NOW,
	FIXTURE_PAGE,
	FIXTURE_WINDOW,
	tracesListFixtureLayer,
	tracesListFixtureProps,
} from "./fixtures"
import { type Search, traceFilterChips, tracesHref } from "./list-derive"
import { withClause, withSpanSearch } from "./list-edits"
import {
	hasOtherOpenDialog,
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

it("traces list", async () => {
	// entry resolves the window from the URL, then asks for the facets and the first page under it
	await story(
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
	)

	// the org namespace pin rides on the list request
	await story(
		Effect.gen(function* () {
			const s = yield* entered({ namespaces: ["other"] }, "shop")
			s.loaded("window", { window: FIXTURE_WINDOW, nowMs: FIXTURE_NOW })
				.keepPending("facets")
				.keepPending("list")
			assert.deepInclude(argsOf(s, "list"), { pinnedNamespace: "shop" })
			// The trace index cannot apply the pin, so its root counts are not asked for.
			assert.isUndefined(argsOf(s, "rootCounts"))
		}),
	)
})

it("clearing the filter rail keeps the time range and the sort", () =>
	story(
		Effect.gen(function* () {
			const s = yield* entered({
				timePreset: "7d",
				sortBy: "durationMs",
				sortDir: "desc",
				services: ["checkout"],
				hasError: true,
			})
			s.send(TracesListMessage.ClickedClearSidebarFilters())
			const { params } = navigated(s)
			assert.deepEqual(Rec.fromEntries(params), {
				timePreset: "7d",
				sortBy: "durationMs",
				sortDir: "desc",
			})
		}),
	))

it("traces list: span count and the root state", async () => {
	// Missing root span keeps the services and drops what a trace with no root cannot be filtered on
	await story(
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
	)

	// a root filter under the namespace pin asks for no list, and the notice's action clears the pin
	await story(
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
	)

	// a span search or a where clause over the missing-root list leaves it: no root span is there to match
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
	// "Without an error" is a filter too: it reaches the URL, the request and the chips.
	const healthy = withClause({}, "has_error = false")
	assert.strictEqual(healthy.hasError, false)
	assert.include(tracesHref(healthy), "hasError=false")
	assert.strictEqual(listInput(healthy, FIXTURE_WINDOW, null, 0).hasError, false)
	assert.deepStrictEqual(
		Arr.map(traceFilterChips(healthy), (chip) => [
			chip.label,
			chip.values,
			chip.remove(healthy).hasError,
		]),
		[["Has error", ["false"], undefined]],
	)
	// A clause that names services alone still applies to traces with no root.
	assert.strictEqual(withClause(rootless, 'service.name = "checkout"').root, "missing")
	assert.strictEqual(withClause(rootless, "").root, "missing")

	// leaving the root-only list drops the filters only the trace index answers
	await story(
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
	)

	// setting a span count bound drops a duration sort, which the trace index cannot answer
	await story(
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
	)
})

it("traces list: the peek sheet", async () => {
	// a peekRow that is not loaded falls back to the trace's first row
	await story(
		Effect.gen(function* () {
			const row = FIXTURE_PAGE.rows[2]
			const s = yield* entered({ peek: row?.traceId, peekRow: "not-loaded" })
			listed(s)
			s.send(TracesListMessage.PressedListKey({ key: "j" }))
			assert.strictEqual(navigated(s).params.get("peek"), FIXTURE_PAGE.rows[3]?.traceId)
		}),
	)

	// a pasted trace opens as a row does, with the list's filters for its way back
	await story(
		Effect.gen(function* () {
			const s = yield* entered({ services: ["checkout"] })
			listed(s)
			s.send(TracesListMessage.PastedTraceId({ traceId: "4bf92f3577b34da6a3ce929d0e0e4736" }))
			const { path, params } = navigated(s)
			assert.strictEqual(path, "/traces/4bf92f3577b34da6a3ce929d0e0e4736")
			assert.include(params.get("services") ?? "", "checkout")
		}),
	)

	// below md Enter opens the trace page and j moves the focus, even with a peek in the URL
	await story(
		Effect.gen(function* () {
			const s = yield* entered({ peek: FIXTURE_PAGE.rows[0]?.traceId }, null, MOBILE)
			listed(s)
			s.send(TracesListMessage.PressedListKey({ key: "j" })).expectNone()
			s.send(TracesListMessage.PressedListKey({ key: "Enter" }))
			const { path, params } = navigated(s)
			assert.strictEqual(path, `/traces/${FIXTURE_PAGE.rows[0]?.traceId}`)
			assert.isNull(params.get("peek"))
		}),
	)
})

describe("traces list: never sent", () => {
	it("an org that sends traces gets no prompt in a quiet window", async () => {
		const html = await componentHtml(
			TracesListPageNoDeps,
			tracesListFixtureProps({ services: ["nowhere"] }),
			tracesListFixtureLayer({ list: { ok: { ...FIXTURE_PAGE, rows: [] } } }),
		)
		assert.notInclude(html, 'data-slot="setup-prompt"')
	})
})

describe("traces list: a page of noise", () => {
	const noise: TracesPage = { rows: [], scannedCount: 100, hiddenCount: 100, limit: 100 }
	const drawn = (page: TracesPage, search: Search = {}) =>
		componentHtml(
			TracesListPageNoDeps,
			tracesListFixtureProps(search),
			tracesListFixtureLayer({ list: { ok: page } }),
		)

	it("says the traces are hidden, and offers the older ones while there are more", async () => {
		const full = await drawn(noise)
		assert.include(full, "Only single-span noise so far")
		assert.include(full, "100 traces hidden")
		assert.include(full, "Look further back")
		assert.notInclude(full, "No traces in this window")

		const last = await drawn({ rows: [], scannedCount: 3, hiddenCount: 3, limit: 100 })
		assert.include(last, "3 traces hidden")
		assert.include(last, "Show noise")
		assert.notInclude(last, "Look further back")
	})

	it("a full per-span page has more behind it, though the engine answers 50 spans at most", async () => {
		const search = { rootOnly: false }
		const { limit = 0 } = listInput(search, FIXTURE_WINDOW, null, 0)
		assert.include(
			await drawn({ rows: [], scannedCount: 50, hiddenCount: 50, limit }, search),
			"Look further back",
		)
	})
})

describe("traces list: edits beside a where clause", () => {
	const clause = 'service.name contains "check" AND http.method = "GET"'
	const filtered = withClause({}, clause)

	it("the clause's text leaves the URL once an edit changes a filter it set, and stays otherwise", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered(filtered)
				s.send(TracesListMessage.ToggledHasError())
				assert.strictEqual(navigated(s).params.get("whereClause"), clause)
				s.send(TracesListMessage.RemovedFilterChip({ id: "httpMethods" }))
				const { params } = navigated(s)
				assert.isNull(params.get("whereClause"))
				assert.isNull(params.get("httpMethods"))
				// The clause's other filter still applies, as its chip says.
				assert.deepStrictEqual(listParam(params, "services"), ["check"])
			}),
		))

	it("a rail pick matches exactly in place of a contains filter", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered(filtered)
				s.send(TracesListMessage.ToggledFacetOption({ facet: "services", name: "checkout" }))
				const { params } = navigated(s)
				assert.deepStrictEqual(listParam(params, "services"), ["checkout"])
				assert.isNull(params.get("serviceMatchMode"))
			}),
		))
})

it("F opens the advanced filter with no traces to list", () =>
	story(
		Effect.gen(function* () {
			const s = yield* entered({ services: ["nowhere"] })
			listed(s, [EMPTY_PAGE])
			s.subscription('traces-list-keys:"list"', TracesListMessage.PressedListKey({ key: "f" }))
				.keepPending("attributeKeys")
				.keepPending("resourceKeys")
			assert.isTrue(s.model.isAdvancedOpen)
		}),
	))

describe("traces list: drawn span count and root state", () => {
	const drawn = (search: Search, fixture: Parameters<typeof tracesListFixtureLayer>[0] = {}) =>
		componentHtml(TracesListPageNoDeps, tracesListFixtureProps(search), tracesListFixtureLayer(fixture))

	it("listing traces with no root keeps only the filters the trace index can apply", async () => {
		{
			const html = await drawn({ root: "missing" })
			assert.include(html, "Missing root span")
			assert.include(html, "Service")
			assert.notInclude(html, "Has error")
			assert.notInclude(html, "Hide single-span noise")
		}
		{
			// the service counts are left out beside traces with no root: they count stored roots
			// The fixture's facets count 8 storefront traces, every one with a stored root.
			assert.include(await drawn({}), 'title="8"')
			const rootless = await drawn({ root: "missing" })
			assert.include(rootless, "storefront")
			assert.notInclude(rootless, 'title="8"')
		}
		{
			// a window that holds only traces with no root still offers the missing root filter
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
		}
		{
			// a root filter under the namespace pin draws the notice in place of the table
			const pinned = (search: Search, pin: string | null) =>
				componentHtml(
					TracesListPageNoDeps,
					tracesListFixtureProps(search, pin),
					tracesListFixtureLayer(),
				)
			const conflict = await pinned({ root: "missing" }, "shop")
			assert.include(conflict, "be narrowed to a pinned namespace")
			assert.include(conflict, "Clear namespace pin")
			assert.include(conflict, "shop")
			// No rows: the list was not asked for.
			assert.notInclude(conflict, FIXTURE_PAGE.rows[0]?.rootName ?? "GET /cart")
			assert.notInclude(await pinned({ root: "missing" }, null), "Clear namespace pin")
			assert.notInclude(await pinned({}, "shop"), "Clear namespace pin")
		}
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

	it("blocks peek list shortcuts while a nested dialog such as the log sheet is open", () => {
		assert.isFalse(hasOtherOpenDialog("traces-peek", ["traces-peek-popup"]))
		assert.isTrue(hasOtherOpenDialog("traces-peek", ["traces-peek-popup", "peek-span-log-sheet-popup"]))
		assert.isFalse(hasOtherOpenDialog("traces-peek", []))
	})
})

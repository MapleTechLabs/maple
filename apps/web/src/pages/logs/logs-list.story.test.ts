// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// `/logs`' own behaviour, ported from the Foldkit page's scene tests: the window, the URL each
// action writes, Reload, the sheet, the live tail and the advanced filter. The explorer pieces'
// own behaviour (rail, stream, volume) is in `packages/views/src/logs/explorer`.
import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import { RefreshLogs } from "@maple/views/logs/queries"
import { FIXTURE_ERROR_LOG, FIXTURE_NOW_MS, FIXTURE_WINDOW, fixtureLog } from "@maple/views/logs/fixtures"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { Navigate, PinNamespace, ShowToast } from "../../app-requests"
import { logsListFixtureProps } from "./fixtures"
import { hasInfraCorrelations, type Search } from "./list-search"
import { CompleteLogsReloadSpin, LogsListMessage, LogsListPageNoDeps } from "./LogsListPage"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

type Steps = Story.Steps<typeof LogsListPageNoDeps>

/** The page entered on `search`; the reads stay out unless a test answers them. */
const entered = (search: Search, pin: string | null = null) =>
	Effect.gen(function* () {
		const s = yield* Story.make(LogsListPageNoDeps, logsListFixtureProps(search, pin))
		s.keepPending("window").keepPending("presence").keepPending("features")
		return s
	})

/** The window answered: the explorer's reads start under it. */
const windowed = (s: Steps) =>
	s
		.loaded("window", { window: FIXTURE_WINDOW, nowMs: FIXTURE_NOW_MS })
		.keepPending("list")
		.keepPending("volume")
		.keepPending("facets")
		.keepPending("attributeKeys")

const QueryArgs = Schema.UndefinedOr(Schema.Record(Schema.String, Schema.Unknown))

/** A query's current args by name; `undefined` while it reads nothing. */
const argsOf = (s: Steps, name: string) =>
	Schema.decodeUnknownSync(QueryArgs)(
		Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args,
	)

/** The pending navigation's URL search and whether it replaces; the Navigate is resolved. */
const navigated = (s: Steps) => {
	const args = Option.getOrUndefined(Arr.findFirst(s.pending, (run) => run.command.name === Navigate.key))
		?.command.args
	s.resolve(Navigate, Component.noop)
	const url = typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
	const isReplace =
		typeof args === "object" && args !== null && "isReplace" in args && args.isReplace === true
	return { params: new URL(url, "https://app.test").searchParams, isReplace }
}

/** A list param as the URL encodes it: one JSON array. */
const listParam = (params: URLSearchParams, name: string): ReadonlyArray<string> | null => {
	const raw = params.get(name)
	return raw === null ? null : Schema.decodeSync(Schema.fromJsonString(Schema.Array(Schema.String)))(raw)
}

describe("logs list", () => {
	it("entry resolves the window from the URL; the reads start under the resolved window", () =>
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
				assert.strictEqual(argsOf(s, "volume"), undefined)
				windowed(s)
				assert.deepInclude(argsOf(s, "volume"), { scope: "org_parity", ...FIXTURE_WINDOW })
			}),
		))

	it("the org namespace pin overrides the URL's namespace filters in the request", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ namespaces: ["other"] }, "shop")
				windowed(s)
				assert.deepInclude(argsOf(s, "facets"), { scope: "org_parity" })
				const args = argsOf(s, "volume")
				const filters =
					typeof args === "object" && args !== null && "filters" in args ? args.filters : null
				assert.deepInclude(filters, { namespaces: ["shop"] })
			}),
		))

	it("a filter from the rail or the stream is written to the URL search", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ timePreset: "1h" })
				s.send(LogsListMessage.ChangedQuery({ query: { severities: ["ERROR"] } })).expectExact(
					Navigate,
				)
				const { params, isReplace } = navigated(s)
				assert.deepStrictEqual(listParam(params, "severities"), ["ERROR"])
				assert.strictEqual(params.get("timePreset"), "1h")
				assert.isFalse(isReplace)
			}),
		))

	it("Clear filters drops every filter, keeping the window", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ severities: ["ERROR"], services: ["checkout"], timePreset: "1h" })
				s.send(LogsListMessage.ClickedClearFilters()).expectExact(Navigate)
				const { params } = navigated(s)
				assert.isNull(params.get("severities"))
				assert.isNull(params.get("services"))
				assert.strictEqual(params.get("timePreset"), "1h")
			}),
		))

	it("Clear exclusions drops negated facets and keeps the included ones", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ severities: ["ERROR"], excludedServices: ["api"] })
				s.send(LogsListMessage.ClickedClearExclusions()).expectExact(Navigate)
				const { params } = navigated(s)
				assert.isNull(params.get("excludedServices"))
				assert.deepStrictEqual(listParam(params, "severities"), ["ERROR"])
			}),
		))

	it("Reload re-resolves the window unsnapped, refetches the reads and spins for the reload", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({})
				windowed(s)
				s.send(LogsListMessage.ClickedReload()).expectExact(RefreshLogs, CompleteLogsReloadSpin)
				assert.isTrue(s.model.isReloading)
				assert.deepInclude(argsOf(s, "window"), { refreshVersion: 1 })
				s.resolve(RefreshLogs, Component.noop)
				s.resolve(CompleteLogsReloadSpin, LogsListMessage.CompletedReloadSpin({ version: 1 }))
				assert.isFalse(s.model.isReloading)
				s.keepPending("window")
			}),
		))

	it("dragging across the volume bars zooms to those buckets, as a replace", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ timePreset: "12h" })
				s.send(
					LogsListMessage.ChoseVolumeRange({
						startTime: "2026-10-01 02:00:00",
						endTime: "2026-10-01 03:00:00",
					}),
				).expectExact(Navigate)
				const { params, isReplace } = navigated(s)
				assert.strictEqual(params.get("startTime"), "2026-10-01 02:00:00")
				assert.strictEqual(params.get("endTime"), "2026-10-01 03:00:00")
				assert.isNull(params.get("timePreset"))
				assert.isTrue(isReplace)
			}),
		))

	it("a row opens the sheet in a new session; another log picked in it keeps the session", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({})
				s.send(LogsListMessage.OpenedLog({ log: FIXTURE_ERROR_LOG, index: 0 }))
				assert.isTrue(s.model.isSheetOpen)
				assert.strictEqual(s.model.sheetSession, 1)
				s.send(LogsListMessage.SelectedSheetLog({ log: fixtureLog(2) }))
				assert.strictEqual(s.model.sheetSession, 1)
				assert.strictEqual(s.model.sheetIndex, null)
				s.send(LogsListMessage.RequestedCloseSheet())
				assert.isFalse(s.model.isSheetOpen)
			}),
		))

	it("a log on a host or pod gets the Infrastructure tab; one without does not", () => {
		assert.isTrue(hasInfraCorrelations(FIXTURE_ERROR_LOG))
		assert.isFalse(hasInfraCorrelations({ ...fixtureLog(1), resourceAttributes: {} }))
	})

	it("an attribute filter from the sheet joins the URL's attribute filters", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({})
				s.send(
					LogsListMessage.ChoseSheetAttributeFilter({
						source: "log",
						key: "http.route",
						value: "/api/checkout",
						negated: false,
					}),
				).expectExact(Navigate)
				assert.deepStrictEqual(listParam(navigated(s).params, "attrs"), [
					"log:http.route=/api/checkout",
				])
			}),
		))

	it("the live tail ticks on the URL's cadence, holds while the reader inspects and is off for a custom range", () =>
		story(
			Effect.gen(function* () {
				const live = yield* entered({ refresh: 5 })
				assert.include(live.subscriptions, "logs-auto-refresh:5")
				live.send(LogsListMessage.ChangedInspecting({ isInspecting: true, isScrolledAway: false }))
				assert.include(live.subscriptions, "logs-auto-refresh:0")
				live.send(LogsListMessage.ChangedInspecting({ isInspecting: false, isScrolledAway: false }))
				live.send(LogsListMessage.TickedAutoRefresh()).expectExact(
					RefreshLogs,
					CompleteLogsReloadSpin,
				)
				assert.deepInclude(argsOf(live, "window"), { refreshVersion: 1 })
				live.resolve(RefreshLogs, Component.noop)
				live.resolve(CompleteLogsReloadSpin, LogsListMessage.CompletedReloadSpin({ version: 1 }))
				live.keepPending("window")
				const fixed = yield* entered({ ...FIXTURE_WINDOW, refresh: 5 })
				assert.include(fixed.subscriptions, "logs-auto-refresh:0")
			}),
		))

	it("stays paused while the sheet shows a row, even after new rows arrive", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ refresh: 5 })
				windowed(s)
				s.send(LogsListMessage.OpenedLog({ log: FIXTURE_ERROR_LOG, index: 0 }))
				s.loaded("list", [{ logs: [FIXTURE_ERROR_LOG], cursor: null }])
				assert.include(s.subscriptions, "logs-auto-refresh:0")
			}),
		))

	it("a picked cadence is written in place; 0 drops it", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ refresh: 5 })
				s.send(LogsListMessage.PickedRefreshInterval({ seconds: 30 })).expectExact(Navigate)
				const on = navigated(s)
				assert.strictEqual(on.params.get("refresh"), "30")
				assert.isTrue(on.isReplace)
				s.send(LogsListMessage.PickedRefreshInterval({ seconds: 0 })).expectExact(Navigate)
				assert.isNull(navigated(s).params.get("refresh"))
			}),
		))

	it("the pinned-namespace notice lifts the app-wide pin", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({}, "shop")
				s.send(LogsListMessage.ClickedClearNamespacePin()).expectExact(PinNamespace)
				assert.deepStrictEqual(s.pending[0]?.command.args, { maybeNamespace: Option.none() })
				s.resolve(PinNamespace, Component.noop)
			}),
		))

	it("a copy in the sheet is toasted, and a saved views failure keeps its tone", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({})
				s.send(LogsListMessage.Copied({ label: "Log JSON", isOk: true })).expectExact(ShowToast)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					type: "success",
					title: "Log JSON copied",
					description: "",
				})
				s.resolve(ShowToast, Component.noop)
				s.send(
					LogsListMessage.RequestedViewsToast({
						type: "error",
						title: "Couldn't update",
						description: "",
					}),
				).expectExact(ShowToast)
				assert.deepInclude(s.pending[0]?.command.args, { type: "error", title: "Couldn't update" })
				s.resolve(ShowToast, Component.noop)
			}),
		))

	it("a picked view goes to its URL", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({})
				s.send(LogsListMessage.OpenedView({ url: "/logs?severities=ERROR" })).expectExact(Navigate)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					url: "/logs?severities=ERROR",
					isReplace: false,
				})
				s.resolve(Navigate, Component.noop)
			}),
		))
})

describe("logs advanced filter", () => {
	it("F or the button opens the dialog on the URL's clause and asks for resource keys", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ whereClause: 'severity = "ERROR"' })
				assert.include(s.subscriptions, "logs-advanced-filter-key:false")
				windowed(s)
				assert.strictEqual(argsOf(s, "resourceKeys"), undefined)
				s.send(LogsListMessage.ClickedAdvancedFilter())
				assert.isTrue(s.model.isAdvancedOpen)
				assert.include(s.subscriptions, "logs-advanced-filter-key:true")
				assert.strictEqual(s.model.advancedDraft, 'severity = "ERROR"')
				assert.deepStrictEqual(argsOf(s, "resourceKeys"), {
					orgId: "org_parity",
					window: FIXTURE_WINDOW,
					signal: "logs",
				})
				s.keepPending("resourceKeys")
			}),
		))

	it("applying writes the clause and the params it sets, and closes the dialog", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({})
				s.send(LogsListMessage.ClickedAdvancedFilter())
				s.send(
					LogsListMessage.ChangedAdvancedDraft({
						value: 'severity = "ERROR" AND service.name = "checkout"',
					}),
				)
				s.send(LogsListMessage.SubmittedAdvanced()).expectExact(Navigate)
				const { params } = navigated(s)
				assert.strictEqual(
					params.get("whereClause"),
					'severity = "ERROR" AND service.name = "checkout"',
				)
				assert.deepStrictEqual(listParam(params, "severities"), ["ERROR"])
				assert.deepStrictEqual(listParam(params, "services"), ["checkout"])
				assert.isFalse(s.model.isAdvancedOpen)
			}),
		))

	it("the applied clause's clear drops the clause and the params it set", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ whereClause: 'severity = "ERROR"', severities: ["ERROR"] })
				s.send(LogsListMessage.ClickedClearWhereClause()).expectExact(Navigate)
				const { params } = navigated(s)
				assert.isNull(params.get("whereClause"))
				assert.isNull(params.get("severities"))
			}),
		))
})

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

it("logs list", async () => {
	// the org namespace pin overrides the URL's namespace filters in the request
	await story(
		Effect.gen(function* () {
			const s = yield* entered({ namespaces: ["other"] }, "shop")
			windowed(s)
			assert.deepInclude(argsOf(s, "facets"), { scope: "org_parity" })
			const args = argsOf(s, "volume")
			const filters =
				typeof args === "object" && args !== null && "filters" in args ? args.filters : null
			assert.deepInclude(filters, { namespaces: ["shop"] })
		}),
	)

	// a log on a host or pod gets the Infrastructure tab; one without does not
	assert.isTrue(hasInfraCorrelations(FIXTURE_ERROR_LOG))
	assert.isFalse(hasInfraCorrelations({ ...fixtureLog(1), resourceAttributes: {} }))

	// the live tail ticks on the URL's cadence, holds while the reader inspects and is off for a custom range
	await story(
		Effect.gen(function* () {
			const live = yield* entered({ refresh: 5 })
			assert.include(live.subscriptions, "logs-auto-refresh:5")
			live.send(LogsListMessage.ChangedInspecting({ isInspecting: true, isScrolledAway: false }))
			assert.include(live.subscriptions, "logs-auto-refresh:0")
			live.send(LogsListMessage.ChangedInspecting({ isInspecting: false, isScrolledAway: false }))
			live.send(LogsListMessage.TickedAutoRefresh()).expectExact(RefreshLogs, CompleteLogsReloadSpin)
			assert.deepInclude(argsOf(live, "window"), { refreshVersion: 1 })
			live.resolve(RefreshLogs, Component.noop)
			live.resolve(CompleteLogsReloadSpin, LogsListMessage.CompletedReloadSpin({ version: 1 }))
			live.keepPending("window")
			const fixed = yield* entered({ ...FIXTURE_WINDOW, refresh: 5 })
			assert.include(fixed.subscriptions, "logs-auto-refresh:0")
		}),
	)

	// dragging over the volume chart is a step Back undoes
	await story(
		Effect.gen(function* () {
			const s = yield* entered({ timePreset: "7d" })
			s.send(LogsListMessage.ChoseVolumeRange(FIXTURE_WINDOW))
			const { params, isReplace } = navigated(s)
			assert.isFalse(isReplace)
			assert.isNull(params.get("timePreset"))
			assert.strictEqual(params.get("startTime"), FIXTURE_WINDOW.startTime)
		}),
	)

	// the pinned-namespace notice lifts the app-wide pin
	await story(
		Effect.gen(function* () {
			const s = yield* entered({}, "shop")
			s.send(LogsListMessage.ClickedClearNamespacePin()).expectExact(PinNamespace)
			assert.deepStrictEqual(s.pending[0]?.command.args, { maybeNamespace: Option.none() })
			s.resolve(PinNamespace, Component.noop)
		}),
	)

	// a copy in the sheet is toasted, and a saved views failure keeps its tone
	await story(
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
	)
})

describe("logs advanced filter", () => {
	it("clearing the search takes the clause that set it along", () =>
		story(
			Effect.gen(function* () {
				const traceId = "4bf92f3577b34da6a3ce929d0e0e4736"
				const s = yield* entered({
					whereClause: `trace_id = "${traceId}"`,
					traceId,
					services: ["checkout"],
				})
				s.send(LogsListMessage.ClickedClearSearch()).expectExact(Navigate)
				const { params } = navigated(s)
				assert.isNull(params.get("traceId"))
				assert.isNull(params.get("whereClause"))
				assert.deepStrictEqual(listParam(params, "services"), ["checkout"])
			}),
		))

	it("clearing the search keeps the clause's other conditions", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({
					whereClause: 'message contains "absent" AND severity = "ERROR"',
					search: "absent",
					severities: ["ERROR"],
				})
				s.send(LogsListMessage.ClickedClearSearch()).expectExact(Navigate)
				const { params } = navigated(s)
				assert.isNull(params.get("search"))
				assert.strictEqual(params.get("whereClause"), 'severity = "ERROR"')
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

	it("the clause's text goes once the rail changes a filter it set", () =>
		story(
			Effect.gen(function* () {
				const whereClause = 'severity = "ERROR"'
				const s = yield* entered({ whereClause, severities: ["ERROR"], services: ["checkout"] })
				s.send(
					LogsListMessage.ChangedQuery({ query: { severities: ["ERROR"], services: undefined } }),
				)
				assert.strictEqual(navigated(s).params.get("whereClause"), whereClause)
				s.send(LogsListMessage.ChangedQuery({ query: { severities: ["ERROR", "WARN"] } }))
				const { params } = navigated(s)
				assert.isNull(params.get("whereClause"))
				assert.deepStrictEqual(listParam(params, "severities"), ["ERROR", "WARN"])
			}),
		))
})

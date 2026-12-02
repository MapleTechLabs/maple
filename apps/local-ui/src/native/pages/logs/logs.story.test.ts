// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Local `/logs`' own behaviour, ported from the Foldkit page's scene tests: the window around the
// clock, the hash each action writes, Refresh, presence and the sheet. The explorer pieces' own
// behaviour (rail search box, stream rows and keys, patterns toggle) is tested in
// `packages/views/src/logs/explorer` and `packages/views/src/kit/logs`.
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { SpanId, TraceId } from "@maple/domain"
import { LOCAL_ORG_ID } from "@maple/query-engine/local"
import { FIXTURE_ERROR_LOG } from "@maple/views/logs/fixtures"
import { RefreshLogs } from "@maple/views/logs/queries"
import { Array as Arr, Effect, Option, Schema, type Scope, String as Str } from "effect"
import { assert, describe, it } from "vitest"
import { boundsForRange, WIDEST_RANGE } from "../../../lib/time"
import { traceHash } from "../../../page/kit/log-sheet"
import { Navigate, RefetchedInPlace, RememberRange, RequestPresence } from "../../outbox"
import { CompleteLocalLogsReloadSpin, LocalLogsMessage } from "./def"
import { FIXTURE_ANCHOR_MS, fixtureProps } from "./fixtures"
import { LocalLogsPageNoDeps } from "./LocalLogsPage"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

type Steps = Story.Steps<typeof LocalLogsPageNoDeps>

/** The page entered at `#/logs?<search>`; the reads stay out unless a test answers them. */
const entered = (search = "") =>
	Effect.gen(function* () {
		const s = yield* Story.make(LocalLogsPageNoDeps, fixtureProps(search))
		s.keepPending("window").keepPending("features")
		return s
	})

/** The window answered at the fixture anchor: the explorer's reads start under it. */
const windowed = (s: Steps, range = "12h") =>
	s
		.loaded("window", { window: boundsForRange(range, FIXTURE_ANCHOR_MS), anchorMs: FIXTURE_ANCHOR_MS })
		.keepPending("list")
		.keepPending("facets")

const QueryArgs = Schema.UndefinedOr(Schema.Record(Schema.String, Schema.Unknown))

/** A query's current args by name; `undefined` while it reads nothing. */
const argsOf = (s: Steps, name: string) =>
	Schema.decodeUnknownSync(QueryArgs)(
		Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args,
	)

/** The pending command's args by key, resolved. */
const takeArgs = (s: Steps, command: { readonly key: string }) =>
	Option.getOrUndefined(Arr.findFirst(s.pending, (run) => run.command.name === command.key))?.command.args

describe("local logs", () => {
	it("entry reads the hash's range around the clock; the reads start under that window", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered("range=1h")
				assert.deepStrictEqual(argsOf(s, "window"), { range: "1h", refreshVersion: 0 })
				assert.strictEqual(argsOf(s, "facets"), undefined)
				windowed(s, "1h")
				assert.deepInclude(argsOf(s, "list"), {
					scope: LOCAL_ORG_ID,
					...boundsForRange("1h", FIXTURE_ANCHOR_MS),
				})
			}),
		))

	it("a filter writes the explorer's spelling into the hash and drops the old one", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered("service=api&range=1h")
				s.send(
					LocalLogsMessage.ChangedQuery({ query: { services: ["api"], severities: ["ERROR"] } }),
				).expectExact(Navigate)
				assert.deepStrictEqual(takeArgs(s, Navigate), {
					hash: "#/logs?range=1h&services=api&severities=ERROR",
					isReplace: false,
				})
				s.resolve(Navigate, Component.noop)
			}),
		))

	it("Patterns writes its mode into the hash, and List takes it out", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(LocalLogsMessage.ChangedQuery({ query: { mode: "patterns" } })).expectExact(Navigate)
				assert.deepInclude(takeArgs(s, Navigate), { hash: "#/logs?mode=patterns" })
				s.resolve(Navigate, Component.noop)
				const p = yield* entered("mode=patterns")
				p.send(LocalLogsMessage.ChangedQuery({ query: {} })).expectExact(Navigate)
				assert.deepInclude(takeArgs(p, Navigate), { hash: "#/logs" })
				p.resolve(Navigate, Component.noop)
			}),
		))

	it("Clear filters drops every filter and keeps the range", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered("services=api&severities=ERROR&search=boom&range=1h")
				s.send(LocalLogsMessage.ClickedClearFilters()).expectExact(Navigate)
				assert.deepStrictEqual(takeArgs(s, Navigate), { hash: "#/logs?range=1h", isReplace: false })
				s.resolve(Navigate, Component.noop)
			}),
		))

	it("a range pick and Widen are remembered by the root, then written to the hash", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered("services=api")
				s.send(LocalLogsMessage.ChangedRange({ range: "6h" })).expectExact(RememberRange)
				assert.deepStrictEqual(takeArgs(s, RememberRange), {
					range: "6h",
					hash: "#/logs?services=api&range=6h",
				})
				s.resolve(RememberRange, Component.noop)
				s.send(LocalLogsMessage.ClickedWidenRange()).expectExact(RememberRange)
				assert.deepInclude(takeArgs(s, RememberRange), { range: WIDEST_RANGE })
				s.resolve(RememberRange, Component.noop)
			}),
		))

	it("an empty window asks the root for signal presence", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(LocalLogsMessage.SettledEmpty()).expectExact(RequestPresence)
				assert.strictEqual(s.pending.length, 1)
				s.resolve(RequestPresence, Component.noop)
			}),
		))

	it("the stale-data notice's Try again refetches as Refresh does", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered()
				assert.include(s.subscriptions, "island-refresh")
				s.subscription("island-refresh", LocalLogsMessage.ClickedRefresh()).expectExact(
					RefreshLogs,
					RefetchedInPlace,
					CompleteLocalLogsReloadSpin,
				)
				assert.deepInclude(argsOf(s, "window"), { refreshVersion: 1 })
				s.resolve(RefreshLogs, Component.noop)
				s.resolve(RefetchedInPlace, Component.noop)
				s.resolve(CompleteLocalLogsReloadSpin, LocalLogsMessage.CompletedReloadSpin({ version: 1 }))
				s.keepPending("window")
			}),
		))

	it("Refresh reads the clock again, refetches every log read and tells the root", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(LocalLogsMessage.ClickedRefresh()).expectExact(
					RefreshLogs,
					RefetchedInPlace,
					CompleteLocalLogsReloadSpin,
				)
				assert.isTrue(s.model.isReloading)
				assert.deepInclude(argsOf(s, "window"), { refreshVersion: 1 })
				s.resolve(RefreshLogs, Component.noop)
				s.resolve(RefetchedInPlace, Component.noop)
				s.resolve(CompleteLocalLogsReloadSpin, LocalLogsMessage.CompletedReloadSpin({ version: 1 }))
				assert.isFalse(s.model.isReloading)
				s.keepPending("window")
			}),
		))

	it("a row opens the sheet on its log; another log keeps the session; close keeps the log", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(LocalLogsMessage.OpenedLog({ log: FIXTURE_ERROR_LOG, index: 0 }))
				assert.isTrue(s.model.isSheetOpen)
				assert.strictEqual(s.model.sheetSession, 1)
				s.send(LocalLogsMessage.SelectedSheetLog({ log: FIXTURE_ERROR_LOG }))
				assert.strictEqual(s.model.sheetSession, 1)
				assert.strictEqual(s.model.sheetIndex, null)
				s.send(LocalLogsMessage.RequestedCloseSheet())
				assert.isFalse(s.model.isSheetOpen)
				assert.strictEqual(s.model.sheetLog, FIXTURE_ERROR_LOG)
			}),
		))

	it("an attribute filter from the sheet lands in the hash's attrs", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(
					LocalLogsMessage.ChoseSheetAttributeFilter({
						source: "log",
						key: "http.route",
						value: "/pay",
						negated: false,
					}),
				).expectExact(Navigate)
				const args = takeArgs(s, Navigate)
				const hash =
					typeof args === "object" && args !== null && "hash" in args ? String(args.hash) : ""
				assert.deepStrictEqual(new URLSearchParams(Str.split("?")(hash)[1]).getAll("attrs"), [
					"log:http.route=/pay",
				])
				s.resolve(Navigate, Component.noop)
			}),
		))

	it("the Filters button opens the drawer below md, and the drawer closes", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(LocalLogsMessage.ClickedOpenFilters())
				assert.isTrue(s.model.isFilterDrawerOpen)
				s.send(LocalLogsMessage.ClosedFilters())
				assert.isFalse(s.model.isFilterDrawerOpen)
			}),
		))

	it("a trace link opens Local's trace page with the log's span selected", () => {
		assert.strictEqual(
			traceHash(TraceId.make("4bf92f3577b34da6a3ce929d0e0e4736"), SpanId.make("00f067aa0ba902b7")),
			"#/traces/4bf92f3577b34da6a3ce929d0e0e4736?spanId=00f067aa0ba902b7",
		)
	})
})

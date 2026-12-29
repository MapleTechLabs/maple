// A board opens on whichever answers first, the HTTP read or live sync, and live sync wins from then on.
import {
	DashboardDocument,
	DashboardNotFoundError,
	DashboardId,
	publicHttpErrorBody,
} from "@maple/domain/http"
import { V2Dashboard, v2WidgetsFromStored } from "@maple/domain/http/v2"
import { createQueryDraft } from "@maple/query-client/query-builder"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { makeQueryDataSource } from "@maple/widgets/dashboard"
import { Array as Arr, Effect, Layer, Number as Num, Option, Ref, Schema, type Scope } from "effect"
import { Component, Query } from "effect/ui"
import { HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { assert, describe, it } from "vitest"
import { ReconnectOrgCollections } from "../../../app-requests"
import { rowToDocument } from "../../../data/collections/dashboards"
import { DashboardBoardSnapshot, ReadDashboardVersions } from "../../../queries/dashboard-view"
import { BLANK, BOARD, EDITOR, IMPORTED, VIEW_NOW } from "../view-states"
import { boardOf, writeGateOf } from "./def"
import { viewFixtureProps } from "./fixtures"
import { documentOf } from "./lib/command-history"
import { ReadViewClock, ViewMessage } from "./messages"
import { ViewPageNoDeps } from "./ViewPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

/** The board after someone renamed it: what live sync, or an edit made here, shows. */
const RENAMED = new DashboardDocument({ ...BOARD, name: "Renamed" })

const EMPTY = new DashboardDocument({ ...BLANK, name: "Empty board" })

const notFound = publicHttpErrorBody(
	new DashboardNotFoundError({
		message: "Dashboard not found",
		dashboardId: Schema.decodeSync(DashboardId)("00000000-0000-4000-8000-000000000001"),
	}),
)

const outage = toLoadFailure(new Error("The API is down"))

/** The page entered, both reads of the board in flight. */
const entered = (search: { readonly mode?: "edit" } = {}) =>
	Effect.map(Story.make(ViewPageNoDeps, viewFixtureProps("org_story", { search })), (s) => {
		s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW }))
		s.loaded("grants", EDITOR)
		s.keepPending("themeColors").keepPending("chartRuntime").keepPending("shares")
		return s
	})

type S = Effect.Success<ReturnType<typeof entered>>

const snapshotArgs = (s: Pick<S, "queryInfo">) =>
	Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === "snapshot"))?.args

const isReadOverHttp = (s: Pick<S, "queryInfo">) => snapshotArgs(s) !== undefined

const shown = (s: S) => {
	const board = boardOf(s.model, s.queries)
	return board._tag === "Ready" ? board.document.name : board._tag
}

const isBlocked = (s: S) => writeGateOf(s.current.props, s.model, s.current.queries()).isWriteBlocked

describe("the first answer opens the board", () => {
	it("HTTP first: the tiles plan at once, read-only, and the newer live board takes over", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				assert.isTrue(isReadOverHttp(s))
				s.loaded("snapshot", BOARD)
				assert.strictEqual(shown(s), "Platform overview")
				assert.isTrue(isBlocked(s))
				s.keepPending("board")
				s.send(ViewMessage.RevealedTile({ widgetId: "total-errors" }))
				s.send(ViewMessage.HidTile({ widgetId: "total-errors" }))
				assert.strictEqual(s.model.tiles["total-errors"]?.held?.gate?._tag, "Request")
				s.loaded("board", { _tag: "Document", document: RENAMED })
				assert.strictEqual(shown(s), "Renamed")
				assert.isFalse(isBlocked(s))
			}),
		))

	it("live first: the HTTP read is dropped, so a later edit is never replaced by it", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.loaded("board", { _tag: "Document", document: BOARD })
				assert.isFalse(isReadOverHttp(s))
				s.loaded("board", { _tag: "Document", document: RENAMED })
				assert.isFalse(isReadOverHttp(s))
				assert.strictEqual(shown(s), "Renamed")
			}),
		))

	it("a deleted board: live sync's answer replaces the board HTTP still had", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.loaded("snapshot", BOARD)
				s.loaded("board", { _tag: "Missing" })
				assert.strictEqual(shown(s), "Missing")
				assert.isFalse(isReadOverHttp(s))
			}),
		))

	it("HTTP fails or knows no such board: the page keeps waiting for live sync", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.loadFailed("snapshot", notFound)
				assert.strictEqual(shown(s), "Loading")
				s.loaded("board", { _tag: "Document", document: BOARD })
				assert.strictEqual(shown(s), "Platform overview")
			}),
		))

	it.each([
		["failed", outage],
		["found no such board", notFound],
	])("HTTP %s on entry and live sync never answers: the board is read again", (_, failure) =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				const opening = snapshotArgs(s)
				s.loadFailed("snapshot", failure)
				s.loaded("board", { _tag: "Unavailable" })
				s.resolve(ReconnectOrgCollections, Component.noop)
				assert.notDeepEqual(snapshotArgs(s), opening)
				assert.strictEqual(shown(s), "Loading")
				s.loaded("snapshot", BOARD)
				assert.strictEqual(shown(s), "Platform overview")
			}),
		),
	)

	it("a read still hanging when the wait ends is replaced, and is not started a third time", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				const opening = snapshotArgs(s)
				s.keepPending("snapshot")
				s.loaded("board", { _tag: "Unavailable" })
				s.resolve(ReconnectOrgCollections, Component.noop)
				const fallback = snapshotArgs(s)
				assert.notDeepEqual(fallback, opening)
				s.keepPending("snapshot")
				s.send(ViewMessage.TimedOutLiveBoard())
				s.resolve(ReconnectOrgCollections, Component.noop)
				assert.deepEqual(snapshotArgs(s), fallback)
			}),
		))

	it("both HTTP reads find no such board: it is missing", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.loadFailed("snapshot", notFound)
				s.loaded("board", { _tag: "Unavailable" })
				s.resolve(ReconnectOrgCollections, Component.noop)
				s.loadFailed("snapshot", notFound)
				assert.strictEqual(shown(s), "Missing")
			}),
		))

	it("a board read on entry is not read again when live sync never answers", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				const opening = snapshotArgs(s)
				s.loaded("snapshot", BOARD)
				s.loaded("board", { _tag: "Unavailable" })
				s.resolve(ReconnectOrgCollections, Component.noop)
				assert.deepEqual(snapshotArgs(s), opening)
				assert.strictEqual(shown(s), "Platform overview")
			}),
		))

	it("live sync fails: the board stays, says so once the wait passed, and recovers", () =>
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(ViewPageNoDeps, viewFixtureProps("org_story"))
				const banner = Locator.text("this dashboard is a snapshot loaded over HTTP")
				s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW }))
				s.loaded("grants", EDITOR)
				s.keepPending("themeColors").keepPending("chartRuntime").keepPending("shares")
				s.loaded("snapshot", EMPTY)
				s.expect(Locator.text("Empty board")).toExist()
				s.expect(banner).toBeAbsent()
				s.loaded("board", { _tag: "Unavailable" })
				s.resolve(ReconnectOrgCollections, Component.noop)
				assert.isTrue(isReadOverHttp(s))
				s.expect(Locator.text("Empty board")).toExist()
				s.expect(banner).toExist()
				s.loaded("board", { _tag: "Document", document: EMPTY })
				s.expect(banner).toBeAbsent()
			}),
		))

	it("an edit session waits for the live board", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ mode: "edit" })
				assert.isFalse(isReadOverHttp(s))
				assert.strictEqual(shown(s), "Loading")
				s.loaded("board", { _tag: "Document", document: BOARD })
				assert.strictEqual(shown(s), "Platform overview")
			}),
		))
})

it("a return to the board reads it over HTTP again, never the last visit's answer", () =>
	Effect.runPromise(
		Effect.gen(function* () {
			const reads = yield* Ref.make(0)
			const fetcher = DashboardBoardSnapshot.toLayer(() =>
				Effect.as(Ref.update(reads, Num.increment), BOARD),
			)
			yield* Effect.provide(
				Effect.gen(function* () {
					yield* DashboardBoardSnapshot.get({ dashboardId: "dash_platform", attempt: 0 })
					yield* Effect.sleep("20 millis")
					yield* DashboardBoardSnapshot.get({ dashboardId: "dash_platform", attempt: 0 })
				}),
				Layer.merge(fetcher, Layer.fresh(Query.layer())),
			)
			assert.strictEqual(yield* Ref.get(reads), 2)
		}),
	))

it("reopening the history reads it again, never the last visit's list", () =>
	Effect.runPromise(
		Effect.gen(function* () {
			const reads = yield* Ref.make(0)
			const versions = { rows: [], hasMore: false, listedAtMs: VIEW_NOW }
			const visit = ReadDashboardVersions.get({ dashboardId: "dash_platform" })
			yield* visit.pipe(
				Effect.andThen(Effect.sleep("20 millis")),
				Effect.andThen(visit),
				Effect.provide(
					Layer.merge(
						ReadDashboardVersions.toLayer(() =>
							Effect.as(Ref.update(reads, Num.increment), versions),
						),
						Layer.fresh(Query.layer()),
					),
				),
			)
			assert.strictEqual(yield* Ref.get(reads), 2)
		}),
	))

const IMPORTED_STORED = Schema.encodeSync(DashboardDocument)(IMPORTED)

it("the HTTP board is the synced one, so its tiles keep their requests when live sync answers", () =>
	Effect.runPromise(
		Effect.gen(function* () {
			const id = "00000000-0000-4000-8000-000000000001"
			const stored = {
				...IMPORTED_STORED,
				id,
				tags: ["platform"],
				sections: [],
				variables: [
					{ name: "env", type: "custom", options: [{ value: "prod" }], defaultValue: "prod" },
				],
				widgets: [
					{
						id: "rate",
						visualization: "chart",
						dataSource: makeQueryDataSource({
							resultShape: "timeseries",
							queries: [createQueryDraft(0)],
							formulas: [],
							comparison: { mode: "none", includePercentChange: true },
						}),
						display: { title: "Throughput", chartId: "query-builder-area" },
						layout: { x: 0, y: 0, w: 6, h: 6 },
					},
				],
			}
			const live = Option.getOrThrow(
				rowToDocument({
					id,
					org_id: "org_story",
					name: stored.name,
					payload_json: stored,
					created_at: stored.createdAt,
					updated_at: stored.updatedAt,
					created_by: "user_ada",
					updated_by: "user_ada",
					version: 1,
				}),
			)
			// As the API sends it: encoded for the wire, then read by the page's client.
			const wire = yield* Schema.encodeUnknownEffect(V2Dashboard)({
				id: live.id,
				object: "dashboard",
				name: live.name,
				description: null,
				tags: live.tags,
				timeRange: live.timeRange,
				widgets: yield* v2WidgetsFromStored(live.widgets),
				sections: live.sections,
				variables: live.variables,
				refreshIntervalSeconds: null,
				importReport: live.importReport,
				createdAt: live.createdAt,
				updatedAt: live.updatedAt,
				version: 1,
			})
			const http = yield* documentOf(yield* Schema.decodeEffect(V2Dashboard)(wire))
			assert.deepStrictEqual(http.widgets, live.widgets)
			assert.deepStrictEqual(http.variables, live.variables)
			assert.deepStrictEqual(http.timeRange, live.timeRange)
			assert.deepStrictEqual(http.importReport, live.importReport)
		}),
	))

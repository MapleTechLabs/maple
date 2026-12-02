// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The HTTP snapshot read while live sync is down, ported from the Foldkit load-fallback scene test.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import {
	DashboardDocument,
	DashboardId,
	DashboardNotFoundError,
	DashboardPersistenceError,
	DashboardStoredConfigInvalidError,
	publicHttpErrorBody,
} from "@maple/domain/http"
import { Array as Arr, Effect, Option, Schema, type Scope, String as Str } from "effect"
import { assert, describe, it } from "vitest"
import { ReconnectOrgCollections } from "../../../app-requests"
import { BLANK, BOARD, EDITOR, VIEW_NOW } from "../view-states"
import { writeGateOf } from "./def"
import { viewFixtureProps } from "./fixtures"
import { ReadViewClock, ViewMessage } from "./messages"
import { ViewPageNoDeps } from "./ViewPage"

const { role } = HtmlLocator

const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const LIVE = Schema.decodeSync(DashboardDocument)({
	...Schema.encodeSync(DashboardDocument)(BOARD),
	name: "Live name",
})

const dashboardId = Schema.decodeSync(DashboardId)("00000000-0000-4000-8000-000000000001")
const notFound = publicHttpErrorBody(
	new DashboardNotFoundError({ dashboardId, message: "No such dashboard." }),
)
const outage = publicHttpErrorBody(new DashboardPersistenceError({ message: "Database unavailable" }))
/** A 500 Maple does not retry on its own. */
const unreadable = publicHttpErrorBody(
	new DashboardStoredConfigInvalidError({
		message: "bad",
		dashboardId,
		component: "document",
		cause: null,
	}),
)

const props = viewFixtureProps("org_story", { search: { mode: "edit" } })

/** Entered with `?mode=edit`, clocked, and the live board's bounded wait passed with no answer. */
const timedOut = Effect.map(Story.make(ViewPageNoDeps, props), (s) => {
	s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW }))
	s.loaded("grants", EDITOR)
	s.keepPending("themeColors").keepPending("chartRuntime").keepPending("shares")
	s.loaded("board", { _tag: "Unavailable" }).expectExact(ReconnectOrgCollections)
	s.resolve(ReconnectOrgCollections, Component.noop)
	return s
})

type Scene = Effect.Success<typeof timedOut>

const argsOf = (s: Scene, name: string) =>
	Option.getOrUndefined(Arr.findFirst(s.queryInfo, (query) => query.name === name))?.args

/** The breadcrumb the page reports: the board's name, or what kept it from loading. */
const breadcrumbOf = (s: Scene) =>
	Option.getOrUndefined(Arr.findFirst(s.subscriptions, Str.startsWith("breadcrumbs:")))

const isEditing = (s: Scene) => writeGateOf(s.current.props, s.model, s.current.queries()).isEditing

/** The snapshot read and shown. */
const snapshotShown = Effect.map(timedOut, (s) => s.loaded("snapshot", BOARD))

describe("dashboard view: board load fallback", () => {
	it("a silent live board reads the HTTP snapshot once and asks the collections to reconnect", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* timedOut
				assert.deepStrictEqual(argsOf(s, "snapshot"), { dashboardId: "dash_platform", attempt: 0 })
				s.keepPending("snapshot")
				s.send(ViewMessage.TimedOutLiveBoard())
				s.resolve(ReconnectOrgCollections, Component.noop)
				assert.deepStrictEqual(argsOf(s, "snapshot"), { dashboardId: "dash_platform", attempt: 0 })
			}),
		))

	it("the snapshot renders read-only, and its tiles still plan their requests", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* snapshotShown
				assert.match(breadcrumbOf(s) ?? "", /Platform overview/)
				assert.isFalse(isEditing(s))
				s.send(ViewMessage.RevealedTile({ widgetId: "total-errors" }))
				s.send(ViewMessage.HidTile({ widgetId: "total-errors" }))
				assert.strictEqual(s.model.tiles["total-errors"]?.held?.gate?._tag, "Request")
				s.send(ViewMessage.ClickedTitle())
				assert.strictEqual(s.model.titleDraft, null)
			}),
		))

	it("the live board arriving after the snapshot takes over and editing comes back", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* snapshotShown
				s.loaded("board", { _tag: "Document", document: LIVE })
				assert.match(breadcrumbOf(s) ?? "", /Live name/)
				assert.isTrue(isEditing(s))
				s.send(ViewMessage.ClickedTitle())
				assert.strictEqual(s.model.titleDraft, "Live name")
			}),
		))

	it("a snapshot answering after the live board is dropped", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* timedOut
				s.keepPending("snapshot")
				s.loaded("board", { _tag: "Document", document: LIVE })
				s.loaded("snapshot", BOARD)
				assert.match(breadcrumbOf(s) ?? "", /Live name/)
				assert.isTrue(isEditing(s))
			}),
		))

	it("a board the API does not know lands on not found", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* timedOut
				s.loadFailed("snapshot", notFound)
				assert.match(breadcrumbOf(s) ?? "", /Not found/)
			}),
		))

	it("Sync again on a shown snapshot reconnects without reading it again", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* snapshotShown
				const snapshotArgs = argsOf(s, "snapshot")
				s.send(ViewMessage.ClickedRetrySync()).expectExact(ReconnectOrgCollections)
				s.resolve(ReconnectOrgCollections, Component.noop)
				assert.deepStrictEqual(argsOf(s, "snapshot"), snapshotArgs)
				assert.match(breadcrumbOf(s) ?? "", /Platform overview/)
				// The live board answering takes over from the snapshot.
				s.loaded("board", { _tag: "Document", document: LIVE })
				assert.match(breadcrumbOf(s) ?? "", /Live name/)
			}),
		))

	it("any other failure shows an error, and Retry reads the board again", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* timedOut
				s.loadFailed("snapshot", outage)
				// An outage is not a missing board.
				assert.match(breadcrumbOf(s) ?? "", /Couldn't load/)
				s.send(ViewMessage.ClickedRetrySync()).expectExact(ReconnectOrgCollections)
				s.resolve(ReconnectOrgCollections, Component.noop)
				assert.match(breadcrumbOf(s) ?? "", /Loading/)
				assert.deepStrictEqual(argsOf(s, "board"), {
					orgId: "org_story",
					dashboardId: "dash_platform",
					attempt: 1,
				})
				s.loaded("board", { _tag: "Unavailable" })
				s.resolve(ReconnectOrgCollections, Component.noop)
				assert.deepStrictEqual(argsOf(s, "snapshot"), { dashboardId: "dash_platform", attempt: 1 })
				s.loaded("snapshot", BOARD)
				assert.match(breadcrumbOf(s) ?? "", /Platform overview/)
			}),
		))
})

/** The same entry drawn as HTML. */
const drawnTimedOut = Effect.map(HtmlScene.make(ViewPageNoDeps, props), (s) => {
	s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW }))
	s.loaded("grants", EDITOR)
	s.keepPending("themeColors").keepPending("chartRuntime").keepPending("shares")
	s.loaded("board", { _tag: "Unavailable" })
	s.resolve(ReconnectOrgCollections, Component.noop)
	return s
})

const SNAPSHOT_BANNER = Locator.text("this dashboard is a snapshot loaded over HTTP")

describe("dashboard view: board load fallback, drawn", () => {
	it("the snapshot draws its banner and editing is off", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* drawnTimedOut
				s.loaded("snapshot", BLANK)
				s.expect(SNAPSHOT_BANNER).toExist()
				s.expect(role("button", { name: "Sync again" })).toExist()
				s.expect(role("button", { name: "Edit dashboard" })).toBeDisabled()
			}),
		))

	it("a failed read draws an error whose Try again reads the board again", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* drawnTimedOut
				s.loadFailed("snapshot", unreadable)
				s.expect(Locator.text("Couldn't load dashboard")).toExist()
				s.click(role("button", { name: /Try again/ }))
				s.resolve(ReconnectOrgCollections, Component.noop)
				s.loaded("board", { _tag: "Unavailable" })
				s.resolve(ReconnectOrgCollections, Component.noop)
				s.loaded("snapshot", BLANK)
				s.expect(Locator.text("Couldn't load dashboard")).toBeAbsent()
				s.expect(SNAPSHOT_BANNER).toExist()
			}),
		))
})

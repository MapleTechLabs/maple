// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Previewing a version, ported from the Foldkit history-preview scene test.
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { DashboardDocument } from "@maple/domain/http"
import { Array as Arr, Effect, Result, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { Navigate, ShowToast } from "../../../app-requests"
import { EDITOR, VIEW_NOW } from "../view-states"
import { viewFixtureProps } from "./fixtures"
import { ReadViewClock, ViewMessage } from "./messages"
import { RemoveBoardWidget } from "./writes"
import { ExportBoard } from "./writes-more"
import { ViewPageNoDeps } from "./ViewPage"

const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const stat = (id: string, endpoint: string, target?: { sectionId: string; tabId: string }) => ({
	id,
	visualization: "stat",
	dataSource: {
		kind: "route",
		endpoint,
		transform: { reduceToValue: { field: "value", aggregate: "first" } },
	},
	display: { title: id, unit: "number" },
	layout: { x: 0, y: 0, w: 3, h: 2 },
	...target,
})

const board = (widgets: ReadonlyArray<unknown>, extra: Readonly<Record<string, unknown>> = {}) =>
	Schema.decodeUnknownSync(DashboardDocument)({
		id: "dash_platform",
		name: "History",
		timeRange: { type: "relative", value: "6h" },
		refreshIntervalSeconds: 60,
		widgets,
		createdAt: "2026-09-19T12:00:00.000Z",
		updatedAt: "2026-09-28T12:00:00.000Z",
		schemaVersion: 3,
		...extra,
	})

const LIVE = board([stat("w", "errors_summary")])
// v2: `w` read another endpoint then, and `gone` was deleted since, inside a group.
const SNAPSHOT = board(
	[stat("w", "service_overview"), stat("gone", "errors_summary", { sectionId: "s1", tabId: "a" })],
	{ sections: [{ id: "s1", title: "Old group", tabs: [{ id: "a", title: "Old group" }] }] },
)

const VERSION = {
	id: "0192a3b4-0000-7000-8000-000000000002",
	versionNumber: 2,
	changeKind: "widget_added" as const,
	changeSummary: null,
	isRestore: false,
	createdAt: "2026-09-29T12:00:00.000Z",
	createdBy: "user_ada",
}

type Search = { readonly mode?: "edit" }

/** The board entered with the history panel open and its list read. */
const listed = (search: Search = { mode: "edit" }) =>
	Effect.gen(function* () {
		const s = yield* Story.make(ViewPageNoDeps, viewFixtureProps("org_story", { search }))
		s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW }))
		s.loaded("grants", EDITOR)
		s.keepPending("themeColors").keepPending("chartRuntime").keepPending("shares")
		s.loaded("board", { _tag: "Document", document: LIVE })
		s.send(ViewMessage.PickedMoreAction({ value: "history" }))
		s.loaded("versions", { rows: [VERSION], listedAtMs: VIEW_NOW })
		return s
	})

type Scene = Effect.Success<ReturnType<typeof listed>>

/** `VERSION` previewed and its snapshot read as `snapshot`. */
const previewed = (s: Scene, snapshot: DashboardDocument = SNAPSHOT) => {
	s.send(ViewMessage.ClickedVersion({ versionId: VERSION.id }))
	s.loaded("versionSnapshot", snapshot)
	return s
}

/** The plan a revealed tile holds once it scrolls out of view: what it would read for the shown board. */
const heldGate = (s: Scene, widgetId: string) => {
	s.send(ViewMessage.RevealedTile({ widgetId }))
	s.send(ViewMessage.HidTile({ widgetId }))
	const gate = s.model.tiles[widgetId]?.held?.gate
	s.send(ViewMessage.RevealedTile({ widgetId }))
	return gate
}

const keyOf = (s: Scene, widgetId: string) => {
	const gate = heldGate(s, widgetId)
	return gate?._tag === "Request" ? gate.request.key : null
}

describe("dashboard view: previewing a version", () => {
	it("a previewed version's own variables resolve, though the live board dropped them", () =>
		expectSteps(
			Effect.gen(function* () {
				const withEnv = board(
					[
						{
							id: "logs",
							visualization: "table",
							dataSource: {
								kind: "route",
								endpoint: "list_logs",
								params: { whereClause: "deployment.environment = $env" },
							},
							display: { title: "Logs" },
							layout: { x: 0, y: 0, w: 6, h: 4 },
						},
					],
					{
						variables: [
							{
								name: "env",
								type: "custom",
								options: [{ value: "production" }, { value: "staging" }],
							},
						],
					},
				)
				const s = previewed(yield* listed(), withEnv)
				const gate = heldGate(s, "logs")
				assert.strictEqual(gate?._tag, "Request")
				assert.match(JSON.stringify(gate), /deployment\.environment = production/)
			}),
		))

	it("a snapshot's tiles plan the snapshot's own queries, not the live board's", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* listed()
				const liveKey = keyOf(s, "w")
				assert.isNotNull(liveKey)
				previewed(s)
				assert.notStrictEqual(keyOf(s, "w"), liveKey)
				assert.isNotNull(keyOf(s, "gone"))
				s.send(ViewMessage.ClickedCancelPreview())
				assert.strictEqual(keyOf(s, "w"), liveKey)
			}),
		))

	it("a failed export says so instead of doing nothing", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = previewed(yield* listed())
				s.send(ViewMessage.PickedMoreAction({ value: "export" })).expectExact(ExportBoard)
				s.resolve(ExportBoard, ViewMessage.CompletedExport({ error: "Disk full" }))
				s.expectExact(ShowToast)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					type: "error",
					title: "Couldn't export the dashboard",
					description: "Disk full",
				})
				s.resolve(ShowToast, Component.noop)
				s.send(ViewMessage.PickedMoreAction({ value: "export" }))
				s.resolve(ExportBoard, ViewMessage.CompletedExport({ error: null })).expectNone()
			}),
		))

	it("Export JSON during a preview exports the previewed version, not the live board", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = previewed(yield* listed())
				s.send(ViewMessage.PickedMoreAction({ value: "export" })).expectExact(ExportBoard)
				const args = s.pending[0]?.command.args
				const sent =
					typeof args === "object" && args !== null && "snapshot" in args ? args.snapshot : null
				assert.deepStrictEqual(
					Schema.is(DashboardDocument)(sent) ? Arr.map(sent.widgets, ({ id }) => id) : null,
					["w", "gone"],
				)
				s.resolve(ExportBoard, ViewMessage.CompletedExport({ error: null }))
			}),
		))
})

describe("dashboard view: a preview is read-only", () => {
	it("a preview offers no writes on its tiles", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = previewed(yield* listed())
				s.send(ViewMessage.PickedWidgetAction({ widgetId: "w", value: "delete" })).expectNone()
				s.send(ViewMessage.PickedWidgetAction({ widgetId: "w", value: "clone" })).expectNone()
				s.send(ViewMessage.ClickedCancelPreview())
				s.send(ViewMessage.PickedWidgetAction({ widgetId: "w", value: "delete" }))
				s.expectExact(RemoveBoardWidget, ShowToast)
				s.resolve(RemoveBoardWidget, ViewMessage.CompletedWrite({ result: Result.succeed("Synced") }))
				s.resolve(ShowToast, Component.noop)
			}),
		))

	it("auto-refresh pauses while a version is previewed", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* listed({})
				s.props((props) => ({ ...props, search: { refresh: 60 } }))
				assert.include(s.subscriptions, "dashboard-auto-refresh:60")
				previewed(s)
				assert.notInclude(s.subscriptions, "dashboard-auto-refresh:60")
				s.send(ViewMessage.ClickedCancelPreview())
				assert.include(s.subscriptions, "dashboard-auto-refresh:60")
			}),
		))

	it("a preview's groups collapse locally and leave the URL alone", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = previewed(yield* listed())
				s.send(ViewMessage.ClickedSectionChevron({ sectionId: "s1", collapsed: true })).expectNone()
				assert.deepStrictEqual(s.model.previewSectionView, { collapsed: "s1" })
				s.send(ViewMessage.ClickedCancelPreview())
				assert.deepStrictEqual(s.model.previewSectionView, {})
			}),
		))

	it("view-state changes keep edit mode in the URL while writes are unavailable", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* listed()
				s.send(ViewMessage.CompletedWrite({ result: Result.fail("Write failed") }))
				s.send(ViewMessage.ClickedSectionChevron({ sectionId: "s1", collapsed: true }))
				s.expectExact(Navigate)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					url: "/dashboards/dash_platform?mode=edit&collapsed=s1",
					isReplace: true,
				})
				s.resolve(Navigate, Component.noop)
			}),
		))
})

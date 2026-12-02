// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The editor's update over its real Commands: seeding, the preview's staging, Apply, and leaving.
import type * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { LeavePage, Navigate, ShowToast } from "../../../app-requests"
import { EDITOR, EDITOR_BOARD, WIDGET_NOW } from "../widget-states"
import { isBlockingNavigation, isDirty, previewWidgetOf } from "./data"
import { widgetFixtureProps } from "./fixtures"
import { ReadWidgetEditorClock, SaveDashboardWidget, WidgetEditorMessage as Msg } from "./messages"
import { WidgetEditorPageNoDeps } from "./WidgetEditorPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const stored = (widgetId: string) =>
	Option.getOrThrow(Arr.findFirst(EDITOR_BOARD.widgets, (widget) => widget.id === widgetId))

/** The editor on `widgetId` with its clock read and the board and grants answered. */
const opened = (widgetId = "throughput", grants: ReadonlyArray<Policy.Permission> = EDITOR) =>
	Effect.gen(function* () {
		const s = yield* Story.make(WidgetEditorPageNoDeps, widgetFixtureProps("org_story", { widgetId }))
		s.expectExact(ReadWidgetEditorClock).resolve(
			ReadWidgetEditorClock,
			Msg.ReadClock({ nowMs: WIDGET_NOW }),
		)
		s.loaded("grants", grants)
		s.keepPending("themeColors").keepPending("chartRuntime")
		s.loaded("board", EDITOR_BOARD)
		return s
	})

describe("widget editor", () => {
	it("the stored widget seeds the editor, opened on the board's range", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				expect(s.model.state?.title).toBe("Throughput by Service")
				expect(s.model.state?.legendPosition).toBe("bottom")
				expect(s.model.state?.pointsMode).toBe("never")
				expect(s.model.timeRange).toEqual({ type: "relative", value: "6h" })
				expect(s.model.sourceMode).toBe("builder")
				assert.isFalse(isDirty(s.model))
			}),
		))

	it("a presentation edit reaches the preview at once; a query edit waits for Run preview", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				const widget = stored("throughput")
				s.send(Msg.ChangedLegend({ legendPosition: "right" }))
				expect(previewWidgetOf(s.model, widget)?.display.chartPresentation?.legend).toBe("right")
				const before = previewWidgetOf(s.model, widget)?.dataSource
				s.send(Msg.ChangedTableLimit({ value: "5" }))
				const queryEdit = s.model.state
				assert.isNotNull(queryEdit)
				s.send(Msg.PickedSelect({ id: "comparison", value: "previous_period" }))
				// The comparison is staged: the preview still runs the opened query set.
				expect(previewWidgetOf(s.model, widget)?.dataSource).toEqual(before)
				s.send(Msg.ClickedRunPreview())
				expect(s.model.staged).toEqual(s.model.state)
			}),
		))

	it("Apply writes the edited widget, then returns to the dashboard in edit mode", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				s.send(Msg.ChangedTitle({ value: "Throughput" }))
				s.send(Msg.ClickedApply()).expectExact(SaveDashboardWidget)
				const args = s.pending[0]?.command.args
				expect(args).toMatchObject({
					orgId: "org_story",
					dashboardId: "dash_platform",
					widget: { id: "throughput", display: { title: "Throughput" } },
				})
				assert.isTrue(s.model.isSaving)
				// A second click while saving starts nothing.
				s.keepPending(SaveDashboardWidget).send(Msg.ClickedApply()).expectExact(SaveDashboardWidget)
				s.resolve(SaveDashboardWidget, Msg.CompletedSave({ error: null }))
				assert.isFalse(s.model.isSaving)
				assert.isFalse(isBlockingNavigation(s.model))
				s.expectExact(Navigate)
				expect(s.pending[0]?.command.args).toEqual({
					url: "/dashboards/dash_platform?mode=edit",
					isReplace: false,
				})
				s.resolve(Navigate, Component.noop)
			}),
		))

	it("a failed save keeps the edits and toasts why", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				s.send(Msg.ChangedTitle({ value: "Throughput" })).send(Msg.ClickedApply())
				s.resolve(
					SaveDashboardWidget,
					Msg.CompletedSave({ error: "Dashboard storage is unavailable" }),
				)
				assert.isFalse(s.model.isSaving)
				assert.isTrue(isDirty(s.model))
				s.expectExact(ShowToast)
				expect(s.pending[0]?.command.args).toEqual({
					type: "error",
					title: "Dashboard storage is unavailable",
					description: "",
					timeoutMs: null,
					action: null,
				})
				s.resolve(ShowToast, Component.noop)
			}),
		))

	it("Cancel asks first only when something changed", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				s.send(Msg.ClickedCancel()).expectExact(Navigate)
				s.resolve(Navigate, Component.noop)
				s.send(Msg.ChangedTitle({ value: "Renamed" }))
					.send(Msg.ClickedCancel())
					.expectNone()
				assert.isTrue(s.model.isLeaveOpen)
				// Stay closes the confirmation and keeps the edits.
				s.send(Msg.ClosedLeaveDialog())
				assert.isFalse(s.model.isLeaveOpen)
				assert.isTrue(isDirty(s.model))
			}),
		))

	it("a held navigation asks, and Discard goes where it was going", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				assert.isFalse(isBlockingNavigation(s.model))
				s.send(Msg.ChangedTitle({ value: "Renamed" }))
				assert.isTrue(isBlockingNavigation(s.model))
				s.send(Msg.BlockedNavigation({ url: "/services" }))
				assert.isTrue(s.model.isLeaveOpen)
				s.send(Msg.ClickedDiscard()).expectExact(LeavePage)
				expect(s.pending[0]?.command.args).toEqual({ url: "/services", isReplace: false })
				assert.isFalse(s.model.isLeaveOpen)
				assert.isFalse(isBlockingNavigation(s.model))
				s.resolve(LeavePage, Component.noop)
			}),
		))

	it("the Raw SQL tab is an unsaved change, and switching back is not", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				s.send(Msg.ChangedSourceMode({ mode: "rawSql" }))
				assert.isTrue(isDirty(s.model))
				s.send(Msg.ChangedSourceMode({ mode: "builder" }))
				assert.isFalse(isDirty(s.model))
			}),
		))

	it("an unknown widget id seeds nothing", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened("gone")
				assert.isNull(s.model.state)
			}),
		))
})

// The editor's not-found state, the where lookups' first focus, and the Builder / Raw SQL round trip.
import { Component } from "effect/ui"

import { Story } from "effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate, ShowToast } from "../../../app-requests"

import { EDITOR, EDITOR_BOARD, WIDGET_NOW } from "../widget-states"
import { isDirty, previewWidgetOf } from "./data"

import { widgetFixtureProps } from "./fixtures"
import { ReadWidgetEditorClock, SaveDashboardWidget, WidgetEditorMessage as Msg } from "./messages"
import { WidgetEditorPageNoDeps } from "./WidgetEditorPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const stored = (widgetId: string) =>
	Option.getOrThrow(Arr.findFirst(EDITOR_BOARD.widgets, (widget) => widget.id === widgetId))

const opened = (widgetId = "throughput") =>
	Effect.gen(function* () {
		const s = yield* Story.make(WidgetEditorPageNoDeps, widgetFixtureProps("org_story", { widgetId }))
		s.expectExact(ReadWidgetEditorClock).resolve(
			ReadWidgetEditorClock,
			Msg.ReadClock({ nowMs: WIDGET_NOW }),
		)
		s.loaded("grants", EDITOR)
		s.keepPending("themeColors").keepPending("chartRuntime")
		s.loaded("board", EDITOR_BOARD)
		return s
	})

const argsOf = (s: { readonly queryInfo: ReadonlyArray<{ name: string; args: unknown }> }, name: string) =>
	Option.getOrUndefined(
		Option.map(
			Arr.findFirst(s.queryInfo, (info) => info.name === name),
			(info) => info.args,
		),
	)

describe("widget editor", () => {
	it("the first focus in the query editor starts the where lookups, once", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				expect(argsOf(s, "autocomplete")).toBeUndefined()
				s.send(Msg.FocusedQueryEditor())
				assert.isTrue(s.model.isAutocompleteActive)
				expect(argsOf(s, "autocomplete")).toMatchObject({ orgId: "org_story" })
				const focused = s.model
				s.keepPending("autocomplete").send(Msg.FocusedQueryEditor()).expectNone()
				expect(s.model).toBe(focused)
			}),
		))
})

describe("widget editor's Apply", () => {
	it("sends what was edited since the widget opened, not the widget a teammate changed", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				s.send(Msg.ChangedTitle({ value: "Mine" }))
				const theirs = { ...EDITOR_BOARD, widgets: [] }
				s.loaded("board", theirs)
				s.send(Msg.ClickedApply()).expectExact(SaveDashboardWidget)
				expect(s.pending[0]?.command.args).toMatchObject({
					edits: { opened: stored("throughput"), edited: { display: { title: "Mine" } } },
				})
				// Refused: the draft stays, and the reason shows.
				s.resolve(SaveDashboardWidget, Msg.CompletedSave({ error: "Someone deleted this widget" }))
				s.expectExact(ShowToast).resolve(ShowToast, Component.noop)
				expect(s.model.state?.title).toBe("Mine")
				assert.isTrue(isDirty(s.model))
			}),
		))

	it("keeps an edit made while the save is out, and leaves only once nothing is unsaved", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				s.send(Msg.ChangedTitle({ value: "First" })).send(Msg.ClickedApply())
				s.keepPending(SaveDashboardWidget).send(Msg.ChangedTitle({ value: "Second" }))
				s.resolve(SaveDashboardWidget, Msg.CompletedSave({ error: null })).expectExact(ShowToast)
				s.resolve(ShowToast, Component.noop)
				expect(s.model.state?.title).toBe("Second")
				assert.isTrue(isDirty(s.model))
				s.send(Msg.ClickedApply())
				s.resolve(SaveDashboardWidget, Msg.CompletedSave({ error: null })).expectExact(Navigate)
				s.resolve(Navigate, Component.noop)
				assert.isFalse(isDirty(s.model))
			}),
		))
})

describe("widget editor's Raw SQL tab", () => {
	it("is an unsaved change, previews the SQL, and Apply writes it only once it scopes to the org", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				s.send(Msg.ChangedSourceMode({ mode: "rawSql" }))
				assert.isTrue(isDirty(s.model))
				expect(previewWidgetOf(s.model, stored("throughput"))?.dataSource).toMatchObject({
					kind: "raw_sql",
				})
				const scoped = s.model.rawSql?.draft.sql ?? expect.unreachable("the tab seeds its SQL")
				s.send(Msg.ChangedSql({ value: "SELECT 1 AS value" }))
				s.send(Msg.ClickedApply()).expectNone()
				assert.isFalse(s.model.isSaving)
				s.send(Msg.ChangedSql({ value: scoped }))
				s.send(Msg.ClickedApply()).expectExact(SaveDashboardWidget)
				expect(s.pending[0]?.command.args).toMatchObject({
					edits: { edited: { id: "throughput", dataSource: { kind: "raw_sql" } } },
				})
				s.resolve(
					SaveDashboardWidget,
					Msg.CompletedSave({ error: "Dashboard storage is unavailable" }),
				)
				s.expectExact(ShowToast).resolve(ShowToast, Component.noop)
			}),
		))
})

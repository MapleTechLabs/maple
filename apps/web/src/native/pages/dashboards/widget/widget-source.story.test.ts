// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The editor's not-found state, the where lookups' first focus, and the Builder / Raw SQL round trip.
import { Component } from "@effect/ui"
import { HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { sqlValueFieldOf } from "../../../../page/dashboards/widget/raw-sql"
import { EDITOR, EDITOR_BOARD, WIDGET_NOW } from "../widget-states"
import { isDirty, previewWidgetOf } from "./data"
import type { WidgetEditorModel } from "./def"
import { seedOf, widgetFixtureProps } from "./fixtures"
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

const sqlFieldOf = (model: WidgetEditorModel) => (model.state === null ? null : sqlValueFieldOf(model.state))

describe("widget editor", () => {
	it("an unknown widget id is the not-found state", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						WidgetEditorPageNoDeps,
						widgetFixtureProps("org_story", { widgetId: "nope" }),
					)
					s.given(seedOf({ widgetId: "nope" }), { board: EDITOR_BOARD, grants: EDITOR })
					s.keepPending("themeColors").keepPending("chartRuntime")
					s.expect(Locator.text("Widget not found")).toExist()
				}),
			),
		).resolves.toBeUndefined())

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
					widget: { id: "throughput", dataSource: { kind: "raw_sql" } },
				})
				s.resolve(
					SaveDashboardWidget,
					Msg.CompletedSave({ error: "Dashboard storage is unavailable" }),
				)
				s.expectExact(ShowToast).resolve(ShowToast, Component.noop)
			}),
		))

	it("keeps a Builder series pick out of the SQL column, and a typed column survives a Builder visit", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				const series =
					s.model.state?.queries[0]?.name ?? expect.unreachable("the fixture has a query")
				s.send(Msg.ChangedStatValueField({ value: series }))
				s.send(Msg.ChangedSourceMode({ mode: "rawSql" }))
				expect(sqlFieldOf(s.model)).toBe("")
				s.send(Msg.ChangedSourceMode({ mode: "builder" }))
				expect(s.model.state?.statValueField).toBe(series)
				s.send(Msg.ChangedSourceMode({ mode: "rawSql" }))
				s.send(Msg.ChangedStatValueField({ value: "duration_ms" }))
				s.send(Msg.ChangedSourceMode({ mode: "builder" }))
				s.send(Msg.ChangedSourceMode({ mode: "rawSql" }))
				expect(sqlFieldOf(s.model)).toBe("duration_ms")
			}),
		))
})

// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The editor and the viewer's role: Raw SQL needs `query:sql`, Apply needs `dashboards:edit` (and
// `query:sql` once the Raw SQL is edited).
import * as Policy from "@maple/domain/policy"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Array as Arr, Effect, Option, type Scope, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { denialTooltip } from "../../../../page/kit/session-grants"
import { WIDGET_STATES, type WidgetCase } from "../widget-states"
import { applyPermission, canApply } from "./data"
import { seedOf, widgetFixtureProps } from "./fixtures"
import type { WidgetEditorModel } from "./def"
import { WidgetTopbar } from "./Topbar"
import { MeasurePreview } from "./view-preview"
import { WidgetEditorPageNoDeps } from "./WidgetEditorPage"
import { EDITOR_BOARD } from "../widget-states"

const { role } = HtmlLocator
const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const caseOf = (widgetId: string): WidgetCase =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(WIDGET_STATES, ([, c]) => c.widgetId === widgetId),
			([, c]) => c,
		),
		() => ({ widgetId }),
	)

/** The page on `widgetId`, seeded, for a viewer holding `grants`. */
const pageAs = (widgetId: string, grants: ReadonlyArray<Policy.Permission>) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(
			WidgetEditorPageNoDeps,
			widgetFixtureProps("org_grants", caseOf(widgetId)),
		)
		s.given(seedOf(caseOf(widgetId)), { board: EDITOR_BOARD, grants })
		s.keepPending("themeColors").keepPending("chartRuntime").expectMount(MeasurePreview())
		return s
	})

/** The top bar's Cancel and Apply over `model`, for a viewer holding `grants`. */
const topbarAs = (model: WidgetEditorModel, grants: ReadonlyArray<Policy.Permission>) =>
	HtmlScene.make(WidgetTopbar, {
		grants,
		permission: applyPermission(model, grants),
		isSaving: false,
		canApply: canApply(model),
	})

const rawSqlTab = role("tab", { name: "Raw SQL" })
const apply = role("button", { name: "Apply" })

/** The Raw SQL widget with its SQL edited. */
const editedSql = (): WidgetEditorModel => {
	const model = seedOf(caseOf("log-volume"))
	const rawSql = model.rawSql
	return rawSql === null
		? model
		: {
				...model,
				rawSql: {
					...rawSql,
					draft: {
						...rawSql.draft,
						sql: Str.replace("count() AS logs", "uniq(TraceId) AS logs")(rawSql.draft.sql),
					},
				},
			}
}

describe("widget editor and the viewer's role", () => {
	it("without query:sql the Raw SQL tab is locked with the denial; the opened PromQL tab stays selected", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* pageAs("request-rate", ["telemetry:read", "dashboards:edit"])
					s.expect(rawSqlTab).toHaveAttribute("aria-disabled", "true")
					s.expect(rawSqlTab).toHaveAttribute("data-tooltip", denialTooltip("query:sql"))
					s.expect(role("tab", { name: "PromQL" })).toHaveAttribute("aria-selected", "true")
				}),
			),
		).resolves.toBeUndefined())

	it("with query:sql the Raw SQL tab can be picked", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* pageAs("request-rate", [
						"telemetry:read",
						"dashboards:edit",
						"query:sql",
					])
					s.expect(rawSqlTab).toHaveAttribute("aria-disabled", "false")
				}),
			),
		).resolves.toBeUndefined())

	it("Apply is locked for a role without dashboards:edit", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* topbarAs(seedOf(caseOf("throughput")), ["telemetry:read", "query:sql"])
					s.expect(apply).toBeDisabled()
					s.expect(role("group", { name: Policy.denialFor("dashboards:edit").message })).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("without query:sql a Raw SQL widget applies as opened, but not once its SQL is edited", () =>
		expect(
			run(
				Effect.gen(function* () {
					const editor: ReadonlyArray<Policy.Permission> = ["telemetry:read", "dashboards:edit"]
					const asOpened = yield* topbarAs(seedOf(caseOf("log-volume")), editor)
					asOpened.expect(apply).toBeDisabled(false)
					asOpened
						.expect(role("group", { name: Policy.denialFor("query:sql").message }))
						.toBeAbsent()
					const edited = yield* topbarAs(editedSql(), editor)
					edited.expect(apply).toBeDisabled()
					edited
						.expect(role("group", { name: Policy.denialFor("query:sql").message }))
						.toHaveAttribute("data-tooltip", denialTooltip("query:sql"))
					const withSql = yield* topbarAs(editedSql(), [...editor, "query:sql"])
					withSql.expect(apply).toBeDisabled(false)
					expect(applyPermission(editedSql(), [...editor, "query:sql"])).toBe("query:sql")
				}),
			),
		).resolves.toBeUndefined())
})

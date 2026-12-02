// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The list, funnel and paths panels: what their edits write, and what blocks Apply.
import { dataSourceEndpoint } from "@maple/widgets/dashboard"
import { Component } from "@effect/ui"
import { Combobox, ComboboxEvents } from "@maple/views/kit/Combobox"
import { Locator } from "@effect/ui/testing"
import { Array as Arr, Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { StepEdit } from "../../../../page/kit/funnel-steps"
import { buildDisplay, validationErrorOf } from "../../../../page/dashboards/widget/lowering"
import { ProductEdit } from "../../../../page/dashboards/widget/product-edit"
import { targetIndex } from "./list-column-drag"
import { GenerateListQueryId, SaveDashboardWidget, WidgetEditorMessage as Msg } from "./messages"
import { boardWith, drawnScene, openedStory, storedOf } from "./widget.testing"

const text = (value: string) => Locator.text(value)
const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const BOARD = boardWith(
	"chart",
	{
		kind: "query",
		resultShape: "timeseries",
		queries: [{ id: "q1", name: "A", dataSource: "traces", aggregation: "count", whereClause: "" }],
	},
	{ title: "Throughput", chartId: "query-builder-line" },
)
const WIDGET = storedOf(BOARD, "w")

const opened = () => openedStory({ board: BOARD, widgetId: "w" })
const edit = (change: ProductEdit) => Msg.ChangedProduct({ edit: change })
const headersOf = (state: { readonly listColumns: ReadonlyArray<{ readonly header: string }> } | null) =>
	Arr.map(state?.listColumns ?? [], (column) => column.header)
const pendingNames = (s: {
	readonly pending: ReadonlyArray<{ readonly command: { readonly name: string } }>
}) => Arr.map(s.pending, ({ command }) => command.name)

describe("list, funnel and paths panels", () => {
	it("a chart switched to a list on logs writes a list_logs widget with its columns", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				s.send(Msg.ClickedPanelType({ panel: "list" }))
					.send(edit(ProductEdit.SetListSource({ source: "logs" })))
					.send(edit(ProductEdit.ChangedListWhere({ value: 'service.name = "api"' })))
					.send(edit(ProductEdit.AddedListColumn()))
					.send(
						edit(
							ProductEdit.ChangedListColumnText({ index: 4, field: "header", value: "Trace" }),
						),
					)
				const state = s.model.state
				expect(headersOf(state)).toEqual(["Time", "Severity", "Service", "Message", "Trace"])
				expect(state === null ? null : buildDisplay(WIDGET, state).listDataSource).toBe("logs")
				// A logs list saves as it is, with no engine query to mint an id for.
				s.send(Msg.ClickedApply()).expectExact(SaveDashboardWidget)
				expect(s.pending[0]?.command.args).toMatchObject({
					widget: { dataSource: { endpoint: "list_logs" } },
				})
				s.resolve(SaveDashboardWidget, Msg.CompletedSave({ error: "offline" }))
				s.expectExact(ShowToast).resolve(ShowToast, Component.noop)
			}),
		))

	it("a column dragged past two centres lands two slots down", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				s.send(Msg.ClickedPanelType({ panel: "list" })).send(
					edit(ProductEdit.SetListSource({ source: "logs" })),
				)
				// Rows 40 px apart: the first row's centre dragged 85 px down passes the next two.
				const to = targetIndex([20, 60, 100, 140], 0, 20 + 85)
				s.send(edit(ProductEdit.MovedListColumn({ index: 0, delta: to })))
				expect(headersOf(s.model.state)).toEqual(["Severity", "Service", "Time", "Message"])
			}),
		))

	it("an engine list takes a fresh query id before it saves", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				s.send(Msg.ClickedPanelType({ panel: "list" }))
					.send(Msg.ClickedApply())
					.expectExact(GenerateListQueryId)
				s.resolve(GenerateListQueryId, Msg.GeneratedListQueryId({ id: "q-fresh" }))
				s.expectExact(SaveDashboardWidget)
				expect(JSON.stringify(s.pending[0]?.command.args)).toContain('"q-fresh"')
				s.resolve(SaveDashboardWidget, Msg.CompletedSave({ error: "offline" }))
				s.expectExact(ShowToast).resolve(ShowToast, Component.noop)
			}),
		))

	it("the paths panel blocks Apply until the anchor names an event", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				s.send(Msg.ClickedPanelType({ panel: "paths" })).keepPending("suggestions")
				expect(s.model.state === null ? null : validationErrorOf(s.model.state)).toBe(
					"The anchor needs an event name or page path",
				)
				s.send(Msg.ClickedApply()).expectNone()
				s.send(
					edit(
						ProductEdit.Step({
							scope: "paths",
							edit: StepEdit.ChangedText({
								index: 0,
								field: "eventName",
								value: "checkout_started",
							}),
						}),
					),
				).send(edit(ProductEdit.SetPathsDirection({ direction: "before" })))
				expect(s.model.state?.paths.anchor).toEqual({ kind: "event", eventName: "checkout_started" })
				s.send(Msg.ClickedApply())
				expect(pendingNames(s)).toContain("widgetEditor/SaveDashboardWidget")
				s.resolve(SaveDashboardWidget, Msg.CompletedSave({ error: "offline" }))
				s.expectExact(ShowToast).resolve(ShowToast, Component.noop)
			}),
		))

	it("the step editor's source select brings the query set back on that source", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				s.send(Msg.ClickedPanelType({ panel: "funnel" }))
				const first = s.model.state?.queries[0]?.id ?? expect.unreachable("the funnel has a query")
				s.send(
					Msg.ChangedQuery({
						queryId: first,
						change: { _tag: "SetSource", source: "product_events" },
					}),
				)
				s.keepPending("suggestions")
				expect(s.model.state?.funnel.source).toBe("product_events")
				expect(s.model.state?.funnel.steps).toEqual([{ kind: "event", eventName: "" }])
				s.send(Msg.PickedSelect({ id: "funnel-source", value: "logs" }))
				expect(s.model.state?.funnel.source).toBe("query_set")
				expect(s.model.state?.queries[0]?.dataSource).toBe("logs")
			}),
		))

	it("a session step moved below step 1 becomes an event step", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				const step = (change: StepEdit) =>
					s.send(edit(ProductEdit.Step({ scope: "funnel", edit: change })))
				s.send(Msg.ClickedPanelType({ panel: "funnel" }))
				step(StepEdit.Added())
				step(StepEdit.Added())
				step(StepEdit.SetKind({ index: 0, kind: "session" }))
				step(StepEdit.Moved({ index: 0, delta: 1 }))
				expect(Arr.map(s.model.state?.funnel.steps ?? [], (candidate) => candidate.kind)).toEqual([
					"event",
					"event",
				])
			}),
		))

	it("typing in a step's event name and picking its kind edit that step", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* opened()
					const step = (change: StepEdit) =>
						s.send(edit(ProductEdit.Step({ scope: "funnel", edit: change })))
					s.send(Msg.ClickedPanelType({ panel: "funnel" }))
					const first =
						s.model.state?.queries[0]?.id ?? expect.unreachable("the funnel has a query")
					s.send(
						Msg.ChangedQuery({
							queryId: first,
							change: { _tag: "SetSource", source: "product_events" },
						}),
					)
					s.keepPending("suggestions")
					step(StepEdit.ChangedText({ index: 0, field: "eventName", value: "signup_completed" }))
					step(StepEdit.Added())
					const missing = text("Step 2 needs an event name, page path or session value")
					const view = yield* drawnScene(s.model, { board: BOARD, widgetId: "w" })
					view.keepPending("suggestions")
					view.expect(missing).toExist()
					view.childEmit(
						Combobox,
						"step-eventName-funnel-1-widget-editor",
						ComboboxEvents.ChangedInput({ value: "checkout_started" }),
					)
					view.expect(missing).toBeAbsent()
					// The kind select edits the step it sits on.
					step(StepEdit.SetKind({ index: 0, kind: "page" }))
					expect(s.model.state?.funnel.steps[0]).toEqual({ kind: "page", pagePath: "" })
				}),
			),
		).resolves.toBeUndefined())

	it("the funnel's view writes only its rendering flags on a query-set funnel", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				s.send(Msg.ClickedPanelType({ panel: "funnel" })).send(
					edit(ProductEdit.SetFunnelVariant({ variant: "dropoff" })),
				)
				const state = s.model.state
				expect(state === null ? null : buildDisplay(WIDGET, state).funnel).toEqual({
					variant: "dropoff",
				})
				expect(dataSourceEndpoint(WIDGET.dataSource)).not.toBe("product_events_funnel")
			}),
		))
})

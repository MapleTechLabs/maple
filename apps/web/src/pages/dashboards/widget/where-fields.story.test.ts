// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The editor's where fields: what each hands its field (vocabulary, lookups) and where an expression
// the field asks for lands. The completion itself (Enter, Tab, blur) is the kit field's, tested there.
import { Scene } from "effect/ui/testing"
import type { FunnelPopulationFilterField } from "@maple/query-model"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { StepEdit } from "../../../kit/funnel-steps"
import { ProductEdit } from "./product-edit"
import {
	WhereField,
	WhereFieldEvents,
	WhereFieldProps,
	WhereFieldWithoutLookups,
} from "../../../kit/WhereField"
import type { WidgetEditorModel } from "./def"
import { MountListColumnDrag } from "./view-list-column"
import { WidgetEditorMessage as Msg } from "./messages"
import { boardWith, drawnScene, openedStory } from "./widget.testing"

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

const COUNTRY: FunnelPopulationFilterField = "country"
const SERVICES = { tracesFacets: { services: ["checkout", "payments"] } }
const COUNTRIES = {
	facets: [
		{ name: "DE", count: null, field: COUNTRY },
		{ name: "FR", count: null, field: COUNTRY },
	],
}

type Drawn = Effect.Success<ReturnType<typeof drawnScene>>

/** The props the view hands its where field `id`. */
const fieldProps = (s: Drawn, id: string): WhereFieldProps | undefined =>
	Option.getOrUndefined(
		Option.flatMap(
			Arr.findFirst(
				[...Scene.children(s.view, WhereField), ...Scene.children(s.view, WhereFieldWithoutLookups)],
				(child) => child.key === id,
			),
			(child) => Schema.decodeUnknownOption(WhereFieldProps)(child.props),
		),
	)

const edited = (...messages: ReadonlyArray<Msg>) =>
	Effect.map(openedStory({ board: BOARD, widgetId: "w" }), (s) => {
		Arr.forEach(messages, (message) => {
			s.send(message)
		})
		return s
	})

const drawn = (model: WidgetEditorModel, lookups: Parameters<typeof drawnScene>[1] = {}) =>
	drawnScene(model, { board: BOARD, widgetId: "w", ...lookups })

describe("widget where fields", () => {
	it("the list filter suggests the provider's services and writes what the field asks for", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* edited(Msg.ClickedPanelType({ panel: "list" }), Msg.FocusedQueryEditor())
					s.keepPending("autocomplete")
					const view = yield* drawn(s.model, { autocomplete: SERVICES })
					view.expectMount(MountListColumnDrag({}))
					expect(fieldProps(view, "widget-list-filter")).toMatchObject({
						id: "widget-list-filter",
						value: "",
						dataSource: "traces",
						values: { services: ["checkout", "payments"] },
					})
					view.childEmit(
						WhereField,
						"widget-list-filter",
						WhereFieldEvents.RequestedExpression({ expression: 'service.name = "payments" ' }),
					)
					expect(fieldProps(view, "widget-list-filter")?.value).toBe('service.name = "payments" ')
				}),
			),
		).resolves.toBeUndefined())

	it("an attribute's values are read only once the provider is active", () =>
		expect(
			run(
				Effect.gen(function* () {
					const inactive = yield* edited(Msg.ClickedPanelType({ panel: "list" }))
					const before = yield* drawn(inactive.model)
					before.expectMount(MountListColumnDrag({}))
					expect(fieldProps(before, "widget-list-filter")?.lookups).toEqual({
						attr: null,
						resource: null,
					})
					const active = yield* edited(
						Msg.ClickedPanelType({ panel: "list" }),
						Msg.FocusedQueryEditor(),
					)
					active.keepPending("autocomplete")
					const after = yield* drawn(active.model)
					after.keepPending("autocomplete").expectMount(MountListColumnDrag({}))
					expect(fieldProps(after, "widget-list-filter")?.lookups).toMatchObject({
						attr: { _tag: "Span" },
						resource: { _tag: "Resource" },
					})
				}),
			),
		).resolves.toBeUndefined())

	it("a list on logs reads its attribute and resource values from logs, not from traces", () =>
		expect(
			run(
				Effect.gen(function* () {
					const active = yield* edited(
						Msg.ClickedPanelType({ panel: "list" }),
						Msg.ChangedProduct({ edit: ProductEdit.SetListSource({ source: "logs" }) }),
						Msg.FocusedQueryEditor(),
					)
					active.keepPending("autocomplete")
					const view = yield* drawn(active.model)
					view.keepPending("autocomplete").expectMount(MountListColumnDrag({}))
					expect(fieldProps(view, "widget-list-filter")?.lookups).toMatchObject({
						attr: { _tag: "Span", source: "logs" },
						resource: { _tag: "Resource", source: "logs" },
					})
				}),
			),
		).resolves.toBeUndefined())

	it("the paths population offers the facets' countries and writes what the field asks for", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* edited(Msg.ClickedPanelType({ panel: "paths" }))
					s.keepPending("suggestions")
					const view = yield* drawn(s.model, { suggestions: COUNTRIES })
					const id = "widget-paths-population"
					expect(fieldProps(view, id)).toMatchObject({
						scope: "product_events",
						values: { productEventFacets: { country: ["DE", "FR"] } },
					})
					view.childEmit(
						WhereField,
						id,
						WhereFieldEvents.RequestedExpression({ expression: 'country = "FR" ' }),
					)
					expect(fieldProps(view, id)?.value).toBe('country = "FR" ')
				}),
			),
		).resolves.toBeUndefined())

	it("Enter with no list open leaves the population text alone", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* edited(Msg.ClickedPanelType({ panel: "funnel" }))
					const first =
						s.model.state?.queries[0]?.id ?? expect.unreachable("the funnel has a query")
					s.send(
						Msg.ChangedQuery({
							queryId: first,
							change: { _tag: "SetSource", source: "product_events" },
						}),
					)
					s.keepPending("suggestions")
					s.send(
						Msg.ChangedProduct({
							edit: ProductEdit.ChangedPopulationFilter({
								scope: "funnel",
								value: "visitor_type = ",
							}),
						}),
					)
					const view = yield* drawn(s.model)
					view.keepPending("suggestions")
					const id = "widget-funnel-population"
					view.childEmit(WhereField, id, WhereFieldEvents.PressedEnterWithoutList())
					expect(fieldProps(view, id)?.value).toBe("visitor_type = ")
				}),
			),
		).resolves.toBeUndefined())

	it("a funnel step's filter completes only `=`, and what it asks for is written into the step", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* edited(Msg.ClickedPanelType({ panel: "funnel" }))
					const first =
						s.model.state?.queries[0]?.id ?? expect.unreachable("the funnel has a query")
					s.send(
						Msg.ChangedQuery({
							queryId: first,
							change: { _tag: "SetSource", source: "product_events" },
						}),
					)
					s.keepPending("suggestions")
					s.send(
						Msg.ChangedProduct({
							edit: ProductEdit.Step({
								scope: "funnel",
								edit: StepEdit.ChangedText({
									index: 0,
									field: "filterClause",
									value: "plan ",
								}),
							}),
						}),
					)
					const view = yield* drawn(s.model)
					view.keepPending("suggestions")
					const id = "widget-step-funnel-0-filter"
					expect(fieldProps(view, id)).toMatchObject({
						value: "plan ",
						scope: "product_event_attributes",
					})
					view.childEmit(
						WhereFieldWithoutLookups,
						id,
						WhereFieldEvents.RequestedExpression({ expression: "plan = " }),
					)
					expect(fieldProps(view, id)?.value).toBe("plan = ")
				}),
			),
		).resolves.toBeUndefined())
})

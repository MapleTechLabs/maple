// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Every builder edit produces the where-clause text the host applies.
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { createQueryDraft, resetQueryForDataSource } from "@maple/query-client/query-builder"
import { Combobox, ComboboxEvents } from "@maple/views/kit/Combobox"
import { Select, SelectEvents } from "@maple/views/kit/Select"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { QueryChange } from "../query-builder/change"
import type { QueryDraft } from "../query-builder/draft"
import { conditionPickerId, operatorSelectId } from "./conditions"
import {
	ENTRY_MODEL,
	QueryPanelEvents as Events,
	type QueryPanelModel,
	type QueryPanelProps,
} from "./messages"
import { QueryPanelNoDeps } from "./QueryPanel"
import {
	addedCondition,
	changedOperator,
	changedValues,
	pickedField,
	removedCondition,
	type RowsStep,
} from "./update"

const draftOf = (dataSource: QueryDraft["dataSource"], whereClause: string): QueryDraft => ({
	...resetQueryForDataSource({ ...createQueryDraft(0), id: "q", name: "A" }, dataSource),
	whereClause,
})
const traces = (whereClause: string) => draftOf("traces", whereClause)
const propsOf = (query: QueryDraft): QueryPanelProps => ({
	query,
	index: 0,
	canRemove: true,
	intervalPlaceholder: "Auto",
	hasHeaderActions: false,
	hasVisibilityToggle: false,
	metricOptions: [],
	metricSearch: "",
	breakdownKeys: { attributes: [], resources: [] },
	values: { services: ["checkout", "api"], resourceAttributeKeys: ["host.name"] },
	window: null,
})

/** The where clause a step leaves as, or null when it leaves none. */
const clauseOf = (step: RowsStep): string | null =>
	step.change?._tag === "SetText" ? step.change.value : null

describe("condition rows", () => {
	it("is set drops the values; is not keeps every value; a comparison keeps one", () => {
		const routes = traces('(attr.http.route = "/cart" OR attr.http.route = "/pay")')
		expect(clauseOf(changedOperator(ENTRY_MODEL, routes, "c0", "exists"))).toBe("attr.http.route exists")
		expect(clauseOf(changedOperator(ENTRY_MODEL, routes, "c0", "!="))).toBe(
			'attr.http.route != "/cart" AND attr.http.route != "/pay"',
		)
		const codes = traces("(attr.http.response.status_code = 500 OR attr.http.response.status_code = 503)")
		expect(clauseOf(changedOperator(ENTRY_MODEL, codes, "c0", ">="))).toBe(
			"attr.http.response.status_code >= 500",
		)
	})

	it("a named field's new value replaces the old one; an attribute's joins the OR group", () => {
		expect(clauseOf(changedValues(ENTRY_MODEL, traces('service.name = "checkout"'), "c0", ["api"]))).toBe(
			'service.name = "api"',
		)
		expect(
			clauseOf(
				changedValues(ENTRY_MODEL, traces('attr.http.route = "/cart"'), "c0", ["/cart", "/pay"]),
			),
		).toBe('(attr.http.route = "/cart" OR attr.http.route = "/pay")')
	})

	it("a typed value holding both quotes is not added", () => {
		const step = changedValues(ENTRY_MODEL, traces('attr.note = "a"'), "c0", ["a", `it's "x"`])
		expect(step.change).toBeNull()
	})

	it("adding a row leaves the clause alone until the row is complete, and opens its field picker", () => {
		const added = addedCondition(ENTRY_MODEL, traces('service.name = "checkout"'))
		expect(added.change).toBeNull()
		expect(added.model.openFieldRow).toBe("c1")
		expect(added.model.conditions).toHaveLength(2)
	})

	it("the field picker drills into a group and back, then a field sets the row's key", () => {
		const query = traces('service.name = "checkout"')
		const added = addedCondition(ENTRY_MODEL, query).model
		const props = propsOf(query)
		const drilled = pickedField(added, props, "c1", "@group:resource")
		expect(drilled.model.fieldDrills).toEqual({ c1: "resource" })
		expect(drilled.model.openFieldRow).toBe("c1")
		const back = pickedField(drilled.model, props, "c1", "@back")
		expect(back.model.fieldDrills).toEqual({ c1: "all" })
		const picked = pickedField(back.model, props, "c1", "span.name")
		expect(picked.model.conditions?.[1]).toMatchObject({ key: "span.name", operator: "=" })
		expect(picked.model.openFieldRow).toBeNull()
	})

	it("removing a row keeps the other clauses as the user wrote them", () => {
		const query = traces('service.name = "checkout" AND span.name = "GET /cart"')
		expect(clauseOf(removedCondition(ENTRY_MODEL, query, "c0"))).toBe('span.name = "GET /cart"')
	})

	it("an edit rewrites only its own clause, and the span select's root_only survives it", () => {
		const query = traces('root_only = true AND service.name = "checkout"')
		expect(clauseOf(changedValues(ENTRY_MODEL, query, "c1", ["api"]))).toBe(
			'root_only = true AND service.name = "api"',
		)
	})
})

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const given = (query: QueryDraft, model: Partial<QueryPanelModel> = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(QueryPanelNoDeps, propsOf(query))
		s.given({ ...ENTRY_MODEL, ...model }, {})
		return s
	})

const button = (name: string | RegExp) => HtmlLocator.role("button", { name })

describe("query panel", () => {
	it("each select, toggle and header action leaves as the host's change or request", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ...traces(""), hidden: false })
					s.childEmit(Select, "source:q", SelectEvents.ChangedValue({ value: "logs" }))
					s.emitted(Events.ChangedQuery({ change: QueryChange.SetSource({ source: "logs" }) }))
					s.childEmit(Select, "spans:q", SelectEvents.ChangedValue({ value: "root" }))
					s.emitted(Events.ChangedQuery({ change: QueryChange.SetRootOnly({ isRootOnly: true }) }))
					s.click(button("Having"))
					s.emitted(Events.ChangedQuery({ change: QueryChange.ToggledAddOn({ key: "having" }) }))
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a new row's field, operator and values print the clause", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(traces('service.name = "checkout"'))
					s.click(button("Add condition"))
					s.childEmit(
						Combobox,
						`${conditionPickerId("q", "c1", "field")}-all`,
						ComboboxEvents.ChangedValue({ value: "span.name" }),
					)
					s.childEmit(
						Select,
						operatorSelectId("q", "c1"),
						SelectEvents.ChangedValue({ value: "!=" }),
					)
					s.childEmit(
						Combobox,
						`${conditionPickerId("q", "c1", "values")}-many`,
						ComboboxEvents.ChangedSelection({ selected: ["GET /cart"], cause: "Picked" }),
					)
					s.emitted(
						Events.ChangedQuery({
							change: QueryChange.SetText({
								field: "whereClause",
								value: 'service.name = "checkout" AND span.name != "GET /cart"',
							}),
						}),
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Text shows the editor over the same clause, and Builder brings the rows back", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(traces('service.name = "checkout"'))
					s.expect(HtmlLocator.role("group", { name: "Conditions for query A" })).toExist()
					s.click(button("Text"))
					s.expect(HtmlLocator.role("group", { name: "Conditions for query A" })).toBeAbsent()
					s.expect(button("Text")).toHaveAttribute("aria-pressed", "true")
					s.click(button("Builder"))
					s.expect(HtmlLocator.role("group", { name: "Conditions for query A" })).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a clause the rows can't show stays in the text editor and says why", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(traces('service.name = "a" OR span.name = "b"'))
					s.expect(
						Locator.text("This filter uses syntax the builder can't show, so it stays in Text."),
					).toExist()
					s.expect(button("Builder")).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a metrics pick and search go to the host", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(draftOf("metrics", ""))
					s.childEmit(Combobox, "metric-q-", ComboboxEvents.ChangedInput({ value: "queue" }))
					s.emitted(Events.ChangedMetricSearch({ search: "queue" }))
					s.childEmit(
						Combobox,
						"metric-q-",
						ComboboxEvents.ChangedValue({ value: "queue.depth::gauge" }),
					)
					s.emitted(Events.PickedMetric({ value: "queue.depth::gauge" }))
				}),
			),
		).resolves.toBeUndefined()
	})
})

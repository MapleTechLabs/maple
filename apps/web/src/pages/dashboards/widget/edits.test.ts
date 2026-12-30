import { createFormulaDraft, createQueryDraft } from "@maple/query-client/query-builder"
import { Array as Arr, Result } from "effect"
import { describe, expect, test } from "vitest"
import { EDITOR_BOARD } from "../widget-states"
import type { EditorState } from "./editor-state"
import { addFormula, addQuery, cloneQuery, removeFormula, removeQuery } from "./edits"
import { editedWidget } from "./data"
import { toInitialState, type Widget } from "./lowering"
import { mergedWidget } from "./merge-edits"
import { initRawSql } from "./raw-sql"
import { storedOf } from "./widget.testing"

const base = toInitialState(storedOf(EDITOR_BOARD, "throughput"))
const three: EditorState = {
	...base,
	queries: Arr.makeBy(3, (index) => ({ ...createQueryDraft(index), id: `q${index}` })),
}
const namesOf = (state: EditorState) => Arr.map(state.queries, (query) => query.name)

describe("a query's letter", () => {
	test("stays when another query goes, so a formula keeps reading the query it named", () => {
		expect(namesOf(removeQuery(three, "q0"))).toEqual(["B", "C"])
	})

	test("is never the one a removed query had, for a new query or a copy", () => {
		const left = removeQuery(three, "q0")
		expect(namesOf(addQuery(left, "new"))).toEqual(["B", "C", "D"])
		expect(namesOf(cloneQuery(left, "q1", "copy"))).toEqual(["B", "C", "D"])
	})

	test("skips a removed last letter while a formula names it", () => {
		const formula = { ...createFormulaDraft(0, ["c", "B"]), id: "f0" }
		const left = removeQuery({ ...three, formulas: [formula] }, "q2")
		expect(namesOf(addQuery(left, "new"))).toEqual(["A", "B", "D"])
		expect(namesOf(cloneQuery(left, "q1", "copy"))).toEqual(["A", "B", "D"])
		expect(namesOf(addQuery({ ...left, formulas: [] }, "new"))).toEqual(["A", "B", "C"])
	})

	test("goes back to a free letter after Z", () => {
		const last = {
			...three,
			queries: [
				{ ...createQueryDraft(1), id: "b" },
				{ ...createQueryDraft(25), id: "z" },
			],
		}
		expect(namesOf(addQuery(last, "new"))).toEqual(["B", "Z", "A"])
		const lowercase = { ...createQueryDraft(0), id: "a", name: "a" }
		const withLowercase = { ...last, queries: [lowercase, ...last.queries.slice(1)] }
		expect(namesOf(addQuery(withLowercase, "new"))).toEqual(["a", "Z", "B"])
		const formula = { ...createFormulaDraft(0, ["A", "B"]), id: "f0" }
		const reserved = { ...last, formulas: [formula], removedLetters: ["A"] }
		expect(namesOf(addQuery(reserved, "new"))).toEqual(["B", "Z", "C"])
	})

	test("follows a new formula that names the query to add next", () => {
		const one = addFormula({ ...three, queries: three.queries.slice(0, 1) }, "f0")
		expect(namesOf(addQuery(one, "new"))).toEqual(["A", "B"])
	})

	test("leaves nothing to save once a copy is removed again", () => {
		expect(removeQuery(cloneQuery(three, "q0", "copy"), "copy")).toEqual(three)
	})
})

describe("edits over a widget someone else changed meanwhile", () => {
	const opened = storedOf(EDITOR_BOARD, "throughput")
	const shown = (display: Partial<Widget["display"]>): Widget => ({
		...opened,
		display: { ...opened.display, ...display },
	})
	const mergedOver = (edited: Widget, current: Widget) =>
		mergedWidget({ opened, untouched: opened, edited, isTitleDerived: false }, current)

	test("keep their changes to every other field, nested ones too", () => {
		const legend = (visibility: "visible" | "hidden", showPoints: boolean) => ({
			chartPresentation: { legend: visibility, showPoints },
		})
		const current = {
			...shown({ description: "Theirs", ...legend("visible", true) }),
			layout: { ...opened.layout, y: 9 },
		}
		expect(mergedOver(shown({ title: "Mine", ...legend("hidden", false) }), current)).toEqual(
			Result.succeed({
				...current,
				display: { ...current.display, title: "Mine", ...legend("hidden", true) },
			}),
		)
	})

	test("are refused where both changed the same field, unless to the same value", () => {
		expect(mergedOver(shown({ title: "Mine" }), shown({ title: "Theirs" }))).toEqual(Result.fail("title"))
		expect(mergedOver(shown({ title: "Same" }), shown({ title: "Same" }))).toEqual(
			Result.succeed(shown({ title: "Same" })),
		)
	})
})

describe("a query edit beside an edit of what is built from the query", () => {
	const lowered = (widget: Widget, patch: (state: EditorState) => Partial<EditorState> = () => ({})) => {
		const state = toInitialState(widget)
		return editedWidget(widget, { ...state, ...patch(state) }, null)
	}
	const openedAs = (
		visualization: Widget["visualization"],
		patch?: (state: EditorState) => Partial<EditorState>,
	) => {
		const stored: Widget = {
			...storedOf(EDITOR_BOARD, "throughput"),
			visualization,
			display: { title: "Requests" },
		}
		return lowered(stored, patch)
	}
	const filtered = (state: EditorState) => ({
		queries: Arr.map(state.queries, (query) => ({ ...query, whereClause: 'service.name = "db"' })),
	})
	const grouped = (state: EditorState) => ({
		queries: Arr.map(state.queries, (query) => ({ ...query, groupBy: ["service.name"] })),
	})
	const mergedOver = (opened: Widget, edited: Widget, current: Widget, isTitleDerived = false) =>
		mergedWidget({ opened, untouched: lowered(opened), edited, isTitleDerived }, current)

	test("is refused for a sparkline, which would draw the other query", () => {
		const stat = openedAs("stat")
		const filter = lowered(stat, filtered)
		const trend = lowered(stat, () => ({ sparklineEnabled: true }))
		expect(trend.display.sparkline?.enabled).toBe(true)
		expect(mergedOver(stat, trend, filter)).toEqual(Result.fail("query"))
		expect(mergedOver(stat, filter, trend)).toEqual(Result.fail("query"))
	})

	test("keeps the query and its own sparkline or columns when the other edit is elsewhere", () => {
		const renamed = () => ({ title: "Renamed" })
		const stat = openedAs("stat", () => ({ sparklineEnabled: true }))
		const table = openedAs("table", grouped)
		Arr.forEach([stat, table], (opened) => {
			const query = lowered(opened, (state) => ({
				queries: Arr.map(filtered(state).queries, (draft) =>
					draft.groupBy.length === 0 ? draft : { ...draft, groupBy: ["span.name"] },
				),
			}))
			const title = lowered(opened, renamed)
			const both = Result.succeed({ ...query, display: { ...query.display, title: "Renamed" } })
			expect(mergedOver(opened, title, query)).toEqual(both)
			expect(mergedOver(opened, query, title)).toEqual(both)
		})
	})

	test("never puts the old query's columns on a table whose query they changed", () => {
		const { columns: _columns, ...bare } = openedAs("table", grouped).display
		const opened = { ...openedAs("table", grouped), display: bare }
		const { columns: _theirs, ...theirDisplay } = lowered(opened, filtered).display
		const current = { ...lowered(opened, filtered), display: theirDisplay }
		const result = mergedOver(
			opened,
			lowered(opened, () => ({ title: "Renamed" })),
			current,
		)
		expect(Result.getOrThrow(result).display).not.toHaveProperty("columns")
	})

	test("names a cleared title after the query as merged", () => {
		const opened = openedAs("stat")
		const cleared = lowered(opened, () => ({ title: "" }))
		const current = lowered(opened, (state) => ({
			queries: Arr.map(state.queries, (query) => ({ ...query, groupBy: ["span.name"] })),
		}))
		expect(cleared.display.title).toBe("Count of traces by service.name")
		expect(Result.getOrThrow(mergedOver(opened, cleared, current, true)).display.title).toBe(
			"Count of traces by span.name",
		)
		// Typed out, the same words are a name somebody chose.
		expect(Result.getOrThrow(mergedOver(opened, cleared, current)).display.title).toBe(
			"Count of traces by service.name",
		)
	})

	test("takes a query edit over their rename, whose save normalized the query", () => {
		const opened: Widget = storedOf(EDITOR_BOARD, "throughput")
		const query = lowered(opened, filtered)
		const renamed = lowered(opened, () => ({ title: "Renamed" }))
		expect(mergedOver(opened, query, renamed)).toEqual(
			Result.succeed({ ...query, display: { ...query.display, title: "Renamed" } }),
		)
	})

	test("never named: keeps the name they typed beside my query, and renames after the query they cleared", () => {
		const bySpan = (state: EditorState) => ({
			queries: Arr.map(state.queries, (query) => ({ ...query, groupBy: ["span.name"] })),
		})
		const named = openedAs("stat")
		const { title: _title, ...untitled } = named.display
		const opened = { ...named, display: untitled }
		const theirs = lowered(opened, () => ({ title: "Theirs" }))
		expect(
			Result.getOrThrow(mergedOver(opened, lowered(opened, bySpan), theirs, true)).display.title,
		).toBe("Theirs")
		const cleared = lowered(named, () => ({ title: "" }))
		expect(Result.getOrThrow(mergedOver(named, lowered(named, bySpan), cleared)).display.title).toBe(
			"Count of traces by span.name",
		)
	})

	test("keeps the chart type they picked whole", () => {
		const typed = (visualization: Widget["visualization"], chartId: string): Widget => {
			const stored = storedOf(EDITOR_BOARD, "throughput")
			return { ...stored, visualization, display: { ...stored.display, chartId } }
		}
		const untouched = typed("pie", "query-builder-pie")
		const merged = mergedWidget(
			{
				opened: typed("chart", "query-builder-pie"),
				untouched,
				edited: { ...untouched, display: { ...untouched.display, title: "Mine" } },
				isTitleDerived: false,
			},
			typed("chart", "query-builder-line"),
		)
		const { visualization, display } = Result.getOrThrow(merged)
		expect([visualization, display.chartId, display.title]).toEqual([
			"chart",
			"query-builder-line",
			"Mine",
		])
	})

	test("takes a list's filter over their rename, whose save only made a new query id", () => {
		const savedAs =
			(id: string, patch: (state: EditorState) => Partial<EditorState>) => (state: EditorState) => ({
				...patch(state),
				queries: Arr.map(state.queries, (query) => ({ ...query, id })),
			})
		const opened = openedAs(
			"list",
			savedAs("first", () => ({})),
		)
		const filter = lowered(
			opened,
			savedAs("mine", () => ({ listRootOnly: false })),
		)
		const renamed = lowered(
			opened,
			savedAs("theirs", () => ({ title: "Renamed" })),
		)
		const both = Result.succeed({ ...filter, display: { ...filter.display, title: "Renamed" } })
		expect(
			mergedWidget(
				{
					opened,
					untouched: lowered(
						opened,
						savedAs("mine", () => ({})),
					),
					edited: filter,
					isTitleDerived: false,
				},
				renamed,
			),
		).toEqual(both)
	})

	test("leaves a cleared title empty once the source is SQL, which names none", () => {
		const opened = openedAs("stat")
		const cleared = lowered(opened, () => ({ title: "" }))
		const source = { kind: "rawSql" as const, draft: initRawSql(opened).draft }
		const current = editedWidget(opened, toInitialState(opened), source)
		const { dataSource, display } = Result.getOrThrow(mergedOver(opened, cleared, current, true))
		expect(dataSource.kind).toBe("raw_sql")
		expect(display.title).toBeUndefined()
	})
})

describe("a formula's label", () => {
	const labelsOf = (state: EditorState) => Arr.map(state.formulas, (formula) => formula.name)
	const formula = (index: number, expression: string) => ({
		...createFormulaDraft(index, ["A", "B"]),
		id: `f${index}`,
		expression,
	})
	const chained = { ...three, formulas: [formula(0, "A"), formula(1, "B"), formula(2, "F2 * 100")] }

	test("stays when another formula goes, so a formula that names it keeps reading it", () => {
		expect(labelsOf(removeFormula(chained, "f0"))).toEqual(["F2", "F3"])
	})

	test("is never one a formula has or names", () => {
		expect(labelsOf(addFormula(removeFormula(chained, "f0"), "new"))).toEqual(["F2", "F3", "F4"])
		expect(labelsOf(addFormula(removeFormula(chained, "f1"), "new"))).toEqual(["F1", "F3", "F4"])
		expect(labelsOf(addFormula({ ...three, formulas: [] }, "new"))).toEqual(["F1"])
	})
})

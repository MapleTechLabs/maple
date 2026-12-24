import { createFormulaDraft, createQueryDraft } from "@maple/query-client/query-builder"
import { Array as Arr } from "effect"
import { describe, expect, test } from "vitest"
import { EDITOR_BOARD } from "../widget-states"
import type { EditorState } from "./editor-state"
import { addFormula, addQuery, cloneQuery, removeFormula, removeQuery } from "./edits"
import { toInitialState } from "./lowering"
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

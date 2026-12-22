import { createQueryDraft } from "@maple/query-client/query-builder"
import { Array as Arr } from "effect"
import { describe, expect, test } from "vitest"
import { EDITOR_BOARD } from "../widget-states"
import type { EditorState } from "./editor-state"
import { addQuery, cloneQuery, removeQuery } from "./edits"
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
})

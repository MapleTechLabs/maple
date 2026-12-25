import { Array as Arr } from "effect"
import { expect, it } from "vitest"
import { nextSort, type Sort } from "./table-sort"

const options = { stringKeys: ["name"], resettable: true }

it.each([
	{ key: "name", directions: ["asc", "desc"] },
	{ key: "cpu", directions: ["desc", "asc"] },
])("a resettable $key column sorts both ways before it returns to source order", ({ key, directions }) => {
	const unsorted: Sort = { key: null, dir: "desc" }
	const first = nextSort<string>(unsorted, key, options)
	const second = nextSort<string>(first, key, options)
	expect([first, second]).toEqual(Arr.map(directions, (dir) => ({ key, dir })))
	expect(nextSort<string>(second, key, options).key).toBeNull()
})

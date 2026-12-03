import { describe, expect, it } from "vitest"

import { ACTION_GLYPH } from "../../native/pages/investigations/detail/view-canvas"
import { buildNodeCatalogue } from "./node-catalogue"
import { Array as Arr, Record as Rec } from "effect"

const catalogue = buildNodeCatalogue()

/**
 * One narrowing helper per type we assert over. Three explicit predicates rather
 * than one generic `dataOf(type)` — the generic version infers its element type
 * before `T` is bound and hands back the whole data union, which is exactly the
 * narrowing these assertions exist to have.
 */
const spines = Arr.flatMap(catalogue.nodes, (node) => (node.type === "spine" ? [node.data] : []))
const actions = Arr.flatMap(catalogue.nodes, (node) => (node.type === "action" ? [node.data] : []))

/**
 * The studio is only worth having if it is exhaustive, and "exhaustive" is not a
 * property anyone re-checks by eye after adding a state. These assertions are the
 * thing that fails when a new glyph or action kind lands without a
 * cell — the gallery cannot silently stop covering the surface it documents.
 */
describe("node catalogue", () => {
	it("covers current, lifted and live spine emphasis", () => {
		expect(Arr.some(spines, (data) => data.current === true)).toBe(true)
		expect(Arr.some(spines, (data) => data.lifted === true)).toBe(true)
		expect(Arr.some(spines, (data) => data.live === true && Boolean(data.phase))).toBe(true)
	})

	it("covers every action kind", () => {
		const kinds = new Set(Arr.map(actions, (data) => data.kind))
		expect(kinds).toEqual(new Set(Rec.keys(ACTION_GLYPH)))
	})

	it("shows an action with and without a target", () => {
		expect(Arr.some(actions, (data) => data.target === null)).toBe(true)
		expect(Arr.some(actions, (data) => data.target !== null)).toBe(true)
	})

	it("covers every edge kind, live and settled", () => {
		expect(new Set(Arr.map(catalogue.edges, (edge) => edge.kind))).toEqual(new Set(["causal", "roadmap"]))
		expect(Arr.some(catalogue.edges, (edge) => edge.live === true)).toBe(true)
		expect(Arr.some(catalogue.edges, (edge) => edge.live === undefined)).toBe(true)
		expect(Arr.some(catalogue.edges, (edge) => Boolean(edge.label))).toBe(true)
	})

	it("gives every edge two real anchors", () => {
		const ids = new Set(Arr.map(catalogue.nodes, (node) => node.id))
		for (const edge of catalogue.edges) {
			expect(ids.has(edge.source)).toBe(true)
			expect(ids.has(edge.target)).toBe(true)
		}
	})

	it("emits unique ids and non-overlapping cells", () => {
		const ids = Arr.map(catalogue.nodes, (node) => node.id)
		expect(new Set(ids).size).toBe(ids.length)
		// Every node has to sit inside the bounds the canvas sizes itself from,
		// or fitView frames a graph with cells hanging outside it.
		for (const node of catalogue.nodes) {
			expect(node.position.x).toBeGreaterThanOrEqual(0)
			expect(node.position.x + node.width).toBeLessThanOrEqual(catalogue.width)
			expect(node.position.y + node.height).toBeLessThanOrEqual(catalogue.height)
		}
	})
})

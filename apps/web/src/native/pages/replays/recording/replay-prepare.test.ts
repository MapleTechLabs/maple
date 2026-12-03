import { Array as Arr, Effect, Order } from "effect"
import { describe, expect, test } from "vitest"
import { normalizeEvents } from "./replay-events"
import { deriveRangeMeta, shiftRangeMeta } from "./replay-meta"
import { prepareRange } from "./replay-prepare"

const ORIGIN = 1_790_000_000_000

/** A chunk of mouse moves, clicks, inputs and scrolls, with idle gaps and a page change. */
const chunkEvents = (seq: number, count: number): ReadonlyArray<unknown> => {
	const start = ORIGIN + seq * 60_000
	const page = {
		type: 4,
		timestamp: start,
		data: { href: `https://shop.acme.test/${seq % 2}`, width: 1440, height: 900 },
	}
	const moves = Arr.makeBy(count, (i) => {
		const timestamp = start + 10 + i * (i % 97 === 0 ? 2_500 : 7)
		return i % 5 === 0
			? { type: 3, timestamp, data: { source: 2, type: 2, id: i } }
			: i % 5 === 1
				? { type: 3, timestamp, data: { source: 5, text: "a", id: i } }
				: i % 5 === 2
					? { type: 3, timestamp, data: { source: 3, id: i, x: 0, y: i } }
					: {
							type: 3,
							timestamp,
							data: { source: 1, positions: [{ x: i, y: i, id: 1, timeOffset: 0 }] },
						}
	})
	return [page, ...moves]
}

describe("prepareRange", () => {
	test("gives the events and meta the loader derived from the raw rows", () => {
		const range = { fromChunkSeq: 3, toChunkSeq: 6 }
		const parsed = [
			{ chunk_seq: 5, events: chunkEvents(5, 3_000) },
			{ chunk_seq: 3, events: chunkEvents(3, 1_500) },
			// Out of range: not this range's events.
			{ chunk_seq: 7, events: chunkEvents(7, 10) },
			// A duplicated, out-of-order chunk, as legacy sessions recorded.
			{ chunk_seq: 6, events: [...chunkEvents(4, 20), ...chunkEvents(4, 20)] },
			{ chunk_seq: 4, events: chunkEvents(4, 800) },
		]
		const rows = [
			...Arr.map(parsed, (row) => ({ chunk_seq: row.chunk_seq, events: JSON.stringify(row.events) })),
			{ chunk_seq: 4, events: "{not json" },
		]
		const prepared = Effect.runSync(prepareRange(range, rows))

		const own = Arr.sort(
			Arr.filter(parsed, (row) => row.chunk_seq >= 3 && row.chunk_seq <= 6),
			Order.mapInput(Order.Number, (row: (typeof parsed)[number]) => row.chunk_seq),
		)
		const expected = normalizeEvents(Arr.flatMap(own, (row) => row.events))
		expect(prepared.events).toEqual(expected)
		Arr.forEach([ORIGIN, ORIGIN - 42_000], (originMs) =>
			expect(shiftRangeMeta(prepared.meta, originMs)).toEqual(
				deriveRangeMeta(range, expected, originMs),
			),
		)
		expect(prepared.meta.actionMarkers.length).toBeGreaterThan(0)
		expect(prepared.meta.inactiveIntervals.length).toBeGreaterThan(0)
	})

	test("a range with no rows is empty, with no meaningful moments", () => {
		const prepared = Effect.runSync(prepareRange({ fromChunkSeq: 0, toChunkSeq: 2 }, []))
		expect(prepared.events).toEqual([])
		expect(prepared.meta).toMatchObject({ firstMs: null, lastMs: null, actionMarkers: [] })
	})
})

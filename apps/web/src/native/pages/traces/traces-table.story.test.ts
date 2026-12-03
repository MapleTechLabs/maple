// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The traces table keeps its virtual window: a scroll stays in it, and only the window nearing the
// end of the loaded rows, or a row's click, reaches the page.
import { Story } from "@effect/ui/testing"
import { Array as Arr, Effect, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { fixtureRow } from "./fixtures"
import {
	nearsEndOf,
	TracesTable,
	TracesTableEvents,
	TracesTableMessage,
	type TracesTableProps,
} from "./traces-table"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const windowOf = (from: number, to: number) =>
	Arr.map(Arr.range(from, to), (index) => ({ index, start: index * 44, end: (index + 1) * 44 }))

const props = (count: number): TracesTableProps => ({
	rows: Arr.map(Arr.range(1, count), (i) => fixtureRow(i)),
	search: {},
	timeZone: "UTC",
	nowMs: 0,
	focusedIndex: null,
	activeIndex: null,
	isMobile: false,
	isWaiting: false,
	isFetchingMore: false,
	isNextFailed: false,
	isCapped: false,
	hasMore: true,
	hiddenCount: 0,
})

describe("traces table", () => {
	it("a window short of the end stays in the table", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(TracesTable, props(100))
				s.send(
					TracesTableMessage.ChangedWindow({ rows: windowOf(0, 30), totalSize: 4400 }),
				).expectNone()
				assert.lengthOf(s.current.model.virtualRows, 31)
				assert.strictEqual(s.current.model.totalSize, 4400)
			}),
		))

	it("a window within 20 rows of the end tells the page", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(TracesTable, props(100))
				s.send(TracesTableMessage.ChangedWindow({ rows: windowOf(70, 80), totalSize: 4400 }))
				assert.deepStrictEqual(s.current.emitted, [TracesTableEvents.NearedEnd()])
				s.emitted(TracesTableEvents.NearedEnd())
			}),
		))

	it("a row's peek and the sort reach the page", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(TracesTable, props(10))
				s.send(TracesTableMessage.PickedRow({ index: 3 }))
				assert.deepStrictEqual(s.current.emitted, [TracesTableEvents.PickedRow({ index: 3 })])
				s.emitted(TracesTableEvents.PickedRow({ index: 3 }))
				s.send(TracesTableMessage.ClickedSort({ key: "durationMs" }))
				assert.deepStrictEqual(s.current.emitted, [
					TracesTableEvents.ClickedSort({ key: "durationMs" }),
				])
				s.emitted(TracesTableEvents.ClickedSort({ key: "durationMs" }))
			}),
		))

	it("a seeded window draws before the virtualizer reports one", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(TracesTable, { ...props(10), initialWindow: windowOf(0, 9) })
				assert.lengthOf(s.current.model.virtualRows, 10)
				assert.strictEqual(s.current.model.totalSize, 440)
			}),
		))
})

describe("nearsEndOf", () => {
	it("is false for an empty window and true from 20 rows before the end", () => {
		assert.isFalse(nearsEndOf([], 100))
		assert.isFalse(nearsEndOf(windowOf(0, 79), 100))
		assert.isTrue(nearsEndOf(windowOf(0, 80), 100))
		// A list shorter than the threshold is near its end at once.
		assert.isTrue(nearsEndOf(windowOf(0, 0), 8))
	})
})

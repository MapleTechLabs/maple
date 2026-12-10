// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Query } from "effect/ui"
import { createCollection, localOnlyCollectionOptions } from "@tanstack/db"
import { Array as Arr, Effect, Fiber, Layer, Ref, Schedule, Schema, type Scope, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { describe, expect, test } from "vitest"
import { liveRows } from "./live"

const Rule = Schema.Struct({ id: Schema.String, name: Schema.String })
type Rule = typeof Rule.Type

class LiveRules extends Query.StreamService<LiveRules>()("test/LiveRules", {
	args: { orgId: Schema.String },
	success: Schema.Array(Rule),
}) {}

/** A fake org collection: a local TanStack collection standing in for the Electric one. */
const fakeCollection = (initialData: Array<Rule>) =>
	createCollection(localOnlyCollectionOptions<Rule>({ getKey: (row) => row.id, initialData }))
type FakeCollection = ReturnType<typeof fakeCollection>

/** TanStack DB notifies on a later tick. */
const tick = Effect.sleep("20 millis")

const namesOf = (rows: ReadonlyArray<Rule>) => Arr.map(rows, (row) => row.name)

/** The query over `collection`, counting how many live queries it opens. */
const run = <A, E>(
	collection: FakeCollection,
	body: (opened: Ref.Ref<number>) => Effect.Effect<A, E, LiveRules | Query.Cache | Scope.Scope>,
) =>
	Effect.runPromise(
		Effect.gen(function* () {
			const opened = yield* Ref.make(0)
			const layer = LiveRules.toLayer(() =>
				Stream.unwrap(
					Effect.as(
						Ref.update(opened, (n) => n + 1),
						liveRows((q) => q.from({ r: collection })),
					),
				),
			)
			return yield* body(opened).pipe(Effect.provide(Layer.merge(layer, Query.layer())))
		}).pipe(Effect.scoped),
	)

/** Waits until the watchers have seen `count` Successes, so each step starts from a known state. */
const seenAtLeast = (seen: Ref.Ref<ReadonlyArray<ReadonlyArray<string>>>, count: number) =>
	Ref.get(seen).pipe(
		Effect.repeat({ while: (all) => all.length < count, schedule: Schedule.spaced("5 millis") }),
		Effect.timeout("2 seconds"),
	)

/** Every Success the entry's watchers see, as rule names. */
const watch = (seen: Ref.Ref<ReadonlyArray<ReadonlyArray<string>>>) =>
	Effect.forkChild(
		Stream.runForEach(LiveRules.changes({ orgId: "org_a" }), (result) =>
			AsyncResult.isSuccess(result)
				? Ref.update(seen, (all) => [...all, namesOf(result.value)])
				: Effect.void,
		),
	)

describe("live stream queries", () => {
	test("a watched entry follows every insert and delete of the collection", () => {
		const collection = fakeCollection([{ id: "a", name: "High error rate" }])
		return run(collection, () =>
			Effect.gen(function* () {
				const seen = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([])
				const watcher = yield* watch(seen)
				yield* seenAtLeast(seen, 1)
				collection.insert({ id: "b", name: "Slow checkout" })
				yield* seenAtLeast(seen, 2)
				collection.delete("a")
				yield* seenAtLeast(seen, 3)
				yield* tick
				yield* Fiber.interrupt(watcher)
				expect(yield* Ref.get(seen)).toEqual([
					["High error rate"],
					["High error rate", "Slow checkout"],
					["Slow checkout"],
				])
			}),
		)
	})

	test("two watchers share one live query, and a read while it is open is served from it", () => {
		const collection = fakeCollection([{ id: "a", name: "High error rate" }])
		return run(collection, (opened) =>
			Effect.gen(function* () {
				const seen = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([])
				yield* watch(seen)
				yield* watch(seen)
				yield* tick
				collection.insert({ id: "b", name: "Slow checkout" })
				yield* tick
				expect(namesOf(yield* LiveRules.get({ orgId: "org_a" }))).toEqual([
					"High error rate",
					"Slow checkout",
				])
				expect(yield* Ref.get(opened)).toBe(1)
			}),
		)
	})
})

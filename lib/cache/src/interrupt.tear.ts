import * as Oracle from "@maple/oracle/simulation"
import { Array as Arr, Effect, Fiber } from "effect"
import { makeEdgeCacheService } from "./edge-cache"
import { makeOutboundSlotsCell } from "./outbound-slots"

// Cancel around the handoff from slot acquisition to the detached read. The slot may
// still be held at interruption, but every backend call has finished by scheduler idle.
const edge = Oracle.effectHost({
	open(bug) {
		const slots = makeOutboundSlotsCell()
		const cache = makeEdgeCacheService(
			{
				name: "memory",
				get: () => Effect.sleep(25),
				put: () => Effect.void,
				delete: () => Effect.void,
			},
			10,
			bug === "leak" ? { ...slots, release: () => {} } : slots,
		)
		return { cache, slots }
	},
	maxOpsBeforeYield: 2,
	run: (app, action: { Cancel: { yields: number } }) =>
		Effect.gen(function* () {
			const read = yield* Effect.forkChild(app.cache.rawGetDetailed("bucket", "key"))
			yield* Effect.forEach(Array.from({ length: action.Cancel.yields }), () => Effect.yieldNow, {
				discard: true,
			})
			yield* Fiber.interrupt(read)
			return app.slots.held()
		}),
	observe: (app) => app.slots.held(),
})
export default Oracle.simulate({
	id: "cache-cancellation",
	bug: "leak",
	maxSteps: 1,
	host: edge,
	initial: () => ({}),
	choices: () => Arr.map([0, 8, 14, 20, 32], (yields) => Oracle.choice({ Cancel: { yields } })),
	step: () => {},
	expected: () => 0,
})

import * as Oracle from "@maple/oracle/simulation"
import { Number as Num, Array as Arr, Effect } from "effect"
import { makeEdgeCacheService, type EdgeCacheReadStatus } from "./edge-cache"
import { makeOutboundSlotsCell } from "./outbound-slots"

// All reads outlast the deadline. After two timeouts the next window admits only one
// probe, even if a whole batch of readers races to get it. No successful read resets it.
const open = (bug: string | undefined) => {
	const slots = makeOutboundSlotsCell()
	let calls = 0
	const cache = makeEdgeCacheService(
		{
			name: "memory",
			get: () =>
				Effect.gen(function* () {
					calls = Num.increment(calls)
					yield* Effect.sleep(25)
				}),
			put: () => Effect.void,
			delete: () => Effect.void,
		},
		10,
		slots,
	)
	return { cache, slots, calls: () => calls, split: bug === "independent-breakers" }
}
type Action = { Read: { clients: number } } | { Wait: { ms: number } }
const edge = Oracle.effectHost({
	open,
	maxOpsBeforeYield: 32,
	run: (app, action: Action) => {
		if ("Wait" in action) return Effect.as(Effect.sleep(action.Wait.ms), Arr.empty<EdgeCacheReadStatus>())
		return Effect.forEach(
			Arr.range(1, action.Read.clients),
			(i) =>
				Effect.map(
					app.cache.rawGetDetailed(app.split ? String(i) : "bucket", String(i)),
					(read) => read.status,
				),
			{ concurrency: "unbounded" },
		)
	},
	observe: (app) => ({ calls: app.calls(), slots: app.slots.held() }),
})
export default Oracle.simulate({
	id: "cache-recovery",
	bug: "independent-breakers",
	maxSteps: 10,
	host: edge,
	initial: () => ({ calls: 0, probeDue: false }),
	choices: () => [
		Oracle.choice({ Read: { clients: 1 } }),
		Oracle.choice({ Read: { clients: 2 } }),
		Oracle.choice({ Read: { clients: 4 } }),
		Oracle.choice({ Wait: { ms: 2100 } }, 2),
	],
	step(state, action) {
		if ("Wait" in action) state.probeDue = true
		else {
			state.calls = Num.sum(state.calls, state.calls < 2 ? action.Read.clients : state.probeDue ? 1 : 0)
			state.probeDue = false
		}
	},
	expected: (state) => ({ calls: state.calls, slots: 0 }),
})

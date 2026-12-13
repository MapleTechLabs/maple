import * as Oracle from "@maple/oracle/simulation"
import { Array as Arr, Effect, Number as Num, Order } from "effect"
import { makeEdgeCacheService, type EdgeCacheReadStatus } from "./edge-cache"
import { makeOutboundSlotsCell } from "./outbound-slots"

// All reads outlast the deadline. After two timeouts the next window admits only one
// probe, even if a whole batch of readers races to get it. No successful read resets it.
// A batch replies with its statuses sorted, since which racer wins the probe is not owed.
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
		return Effect.map(
			Effect.forEach(
				Arr.range(1, action.Read.clients),
				(i) =>
					Effect.map(
						app.cache.rawGetDetailed(app.split ? String(i) : "bucket", String(i)),
						(read) => read.status,
					),
				{ concurrency: "unbounded" },
			),
			Arr.sort(Order.String),
		)
	},
	observe: (app) => ({ calls: app.calls(), slots: app.slots.held() }),
})
const admitted = (state: { calls: number; probeDue: boolean }, clients: number) =>
	state.calls < 2 ? clients : state.probeDue ? 1 : 0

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
			state.calls = Num.sum(state.calls, admitted(state, action.Read.clients))
			state.probeDue = false
		}
	},
	// Every admitted read times out; the rest are skipped. "skipped" sorts first.
	expectedReply: (state, action) => {
		if ("Wait" in action) return Arr.empty<EdgeCacheReadStatus>()
		const skips = Num.subtract(action.Read.clients, admitted(state, action.Read.clients))
		return Arr.map(Arr.range(1, action.Read.clients), (i): EdgeCacheReadStatus =>
			i <= skips ? "skipped" : "timeout",
		)
	},
	expected: (state) => ({ calls: state.calls, slots: 0 }),
})

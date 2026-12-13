import * as Oracle from "@maple/oracle/simulation"
import { Array as Arr, Number as Num, Order } from "effect"
import { makeSerializedFlush } from "./flush-core"

type Action = { Flush: { urgent: boolean; stuck: boolean } } | { Wait: { ms: number } }

// An unload starts immediately. Ordinary drains wait for all earlier work to settle
// or hit its own 15s deadline. Only the transport is simulated.
const open = (parallel: boolean) => {
	const started: number[] = []
	let issued = 0
	const drain = async (id: number, stuck: boolean) => {
		started.push(id)
		if (stuck) await new Promise<never>(() => {})
	}
	const queue = makeSerializedFlush(drain)
	return {
		started,
		send(urgent: boolean, stuck: boolean) {
			const run = parallel ? drain : urgent ? queue.now : queue
			issued = Num.increment(issued)
			void run(issued, stuck)
		},
	}
}

const flush = Oracle.host<ReturnType<typeof open>, Action, null, number[]>({
	clock: "virtual",
	open: ({ bug }) => open(bug === "parallel"),
	async act(app, action, { clock }) {
		if ("Wait" in action) await clock?.advanceMs(action.Wait.ms)
		else app.send(action.Flush.urgent, action.Flush.stuck)
		return null
	},
	observe: (app) => [...app.started],
})

interface Model {
	now: number
	available: number
	starts: Array<{ id: number; time: number }>
}

export default Oracle.simulate({
	id: "sdk-flush",
	bug: "parallel",
	maxSteps: 16,
	host: flush,
	initial: (): Model => ({ now: 0, available: 0, starts: [] }),
	choices: () => [
		Oracle.choice({ Flush: { urgent: false, stuck: false } }, 2),
		Oracle.choice({ Flush: { urgent: false, stuck: true } }),
		Oracle.choice({ Flush: { urgent: true, stuck: false } }),
		Oracle.choice({ Flush: { urgent: true, stuck: true } }),
		Oracle.choice({ Wait: { ms: 14999 } }),
		Oracle.choice({ Wait: { ms: 1 } }),
		Oracle.choice({ Wait: { ms: 15000 } }),
	],
	step(state, action) {
		if ("Wait" in action) {
			state.now = Num.sum(state.now, action.Wait.ms)
			return
		}
		const { urgent, stuck } = action.Flush
		const start = urgent ? state.now : Num.max(state.now, state.available)
		state.starts.push({ id: Num.increment(state.starts.length), time: start })
		state.available = Num.max(state.available, Num.sum(start, stuck ? 15000 : 0))
	},
	expected: (state) => {
		const due = Arr.filter(state.starts, (entry) => entry.time <= state.now)
		return Arr.map(
			Arr.sortWith(due, (entry) => entry.time, Order.Number),
			(entry) => entry.id,
		)
	},
})

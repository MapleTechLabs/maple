import * as Oracle from "@maple/oracle/simulation"
import { Array as Arr, Number as Num, Order } from "effect"
import { makeSerializedFlush } from "./flush-core"

type Action = { Flush: { urgent: boolean; stuck: boolean } } | { Wait: { ms: number } }

// An unload starts immediately. Ordinary drains wait for all earlier work to settle
// or hit its own 15s deadline. Only the transport is simulated: a POST takes 100ms,
// a stuck one never answers, and the caller's promise settles only when the POST does.
const POST_MS = 100

const open = (parallel: boolean) => {
	const started: number[] = []
	const finished: number[] = []
	let issued = 0
	const drain = async (id: number, stuck: boolean) => {
		started.push(id)
		await (stuck ? new Promise<never>(() => {}) : new Promise((resolve) => setTimeout(resolve, POST_MS)))
	}
	const queue = makeSerializedFlush(drain)
	return {
		started,
		finished,
		send(urgent: boolean, stuck: boolean) {
			const run = parallel ? drain : urgent ? queue.now : queue
			issued = Num.increment(issued)
			const id = issued
			void run(id, stuck).then(() => finished.push(id))
		},
	}
}

interface Snapshot {
	readonly started: number[]
	readonly finished: number[]
}

const flush = Oracle.host<ReturnType<typeof open>, Action, null, Snapshot>({
	clock: "virtual",
	open: ({ bug }) => open(bug === "parallel"),
	async act(app, action, { clock }) {
		if ("Wait" in action) await clock?.advanceMs(action.Wait.ms)
		else app.send(action.Flush.urgent, action.Flush.stuck)
		return null
	},
	observe: (app) => ({ started: [...app.started], finished: [...app.finished] }),
})

interface Model {
	now: number
	available: number
	starts: Array<{ id: number; time: number; stuck: boolean }>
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
		Oracle.choice({ Wait: { ms: 99 } }),
		Oracle.choice({ Wait: { ms: 15000 } }),
	],
	step(state, action) {
		if ("Wait" in action) {
			state.now = Num.sum(state.now, action.Wait.ms)
			return
		}
		const { urgent, stuck } = action.Flush
		const start = urgent ? state.now : Num.max(state.now, state.available)
		state.starts.push({ id: Num.increment(state.starts.length), time: start, stuck })
		state.available = Num.max(state.available, Num.sum(start, stuck ? 15000 : POST_MS))
	},
	// Every POST lasts the same, so completions keep start order; a stuck one never completes.
	expected: (state) => {
		const due = Arr.filter(state.starts, (entry) => entry.time <= state.now)
		const begun = Arr.sortWith(due, (entry) => entry.time, Order.Number)
		const done = Arr.filter(begun, (entry) => !entry.stuck && Num.sum(entry.time, POST_MS) <= state.now)
		return { started: Arr.map(begun, (entry) => entry.id), finished: Arr.map(done, (entry) => entry.id) }
	},
})

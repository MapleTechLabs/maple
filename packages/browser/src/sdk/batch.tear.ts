import { fail, g, generated, host, test } from "@maple/oracle/simulation"
import { BatchQueue } from "./batch"
import { ExportResultCode } from "./span"

// Spans or logs queue up while the network is quick, slow, failing or silent. Every accepted item
// goes to the exporter exactly once and in order; a flush settles only once everything accepted
// before it has settled; a shutdown closes the exporter last, and never hangs.
const DELAY_MS = 1_000
const EXPORT_TIMEOUT_MS = 30_000

type Network = "ok" | "slow" | "fails" | "silent" | "throws"
type Action =
	| { readonly op: "add"; readonly count: number }
	| { readonly op: "flush" }
	| { readonly op: "shutdown" }
	| { readonly op: "network"; readonly network: Network }
	| { readonly op: "wait"; readonly ms: number }

interface Snapshot {
	readonly accepted: number
	readonly exported: number
	readonly repeatedOrReordered: boolean
	readonly flushedEarly: boolean
	readonly exporterClosedEarly: boolean
	readonly shutdown: "no" | "asked" | "done"
	/** Virtual milliseconds since the last add, flush or shutdown. */
	readonly idleMs: number
}

const open = (bug: string | undefined, strict: boolean) => {
	let network: Network = "ok"
	let accepted = 0
	const exported: number[] = []
	/** Items whose export has settled, or timed out, by id. */
	const settled = new Set<number>()
	let openExports = 0
	let flushedEarly = false
	let exporterClosedEarly = false
	let shutdown: Snapshot["shutdown"] = "no"
	let idleMs = 0
	const queue = new BatchQueue<number>(
		{
			export(items, callback) {
				exported.push(...items)
				openExports += 1
				let done = false
				const settle = (ok: boolean) => {
					if (done) return
					done = true
					openExports -= 1
					for (const item of items) settled.add(item)
					callback(ok ? { code: ExportResultCode.SUCCESS } : { code: ExportResultCode.FAILED })
				}
				if (network === "throws") {
					done = true
					openExports -= 1
					for (const item of items) settled.add(item)
					throw new Error("cannot serialize")
				}
				if (network === "silent") {
					// The queue gives up on it after its own timeout, so it counts as settled just before that;
					// the answer itself comes long after, when nobody waits for it.
					setTimeout(() => {
						for (const item of items) settled.add(item)
						openExports -= 1
					}, EXPORT_TIMEOUT_MS - 1)
					setTimeout(() => callback({ code: ExportResultCode.SUCCESS }), 20 * EXPORT_TIMEOUT_MS)
					return
				}
				setTimeout(() => settle(network !== "fails"), network === "slow" ? 5_000 : 20)
			},
			async shutdown() {
				exporterClosedEarly ||= openExports > 0 || exported.length < accepted
			},
		},
		DELAY_MS,
		strict,
	)
	const watchFlush = (flush: Promise<void>) => {
		const upTo = accepted
		const check = () => {
			for (let item = 0; item < upTo; item++) if (!settled.has(item)) flushedEarly = true
		}
		return flush.then(check, check)
	}
	return {
		async act(action: Action, advance: (ms: number) => Promise<void> | void) {
			if (action.op === "wait") {
				await advance(action.ms)
				idleMs += action.ms
				return null
			}
			if (action.op === "network") {
				network = action.network
				return null
			}
			idleMs = 0
			if (action.op === "add")
				for (let i = 0; i < action.count; i++) {
					if (shutdown !== "no") queue.add(-1)
					else {
						queue.add(accepted)
						accepted += 1
						// The planted fault: the tracer ends a span twice.
						if (bug === "double-add") queue.add(accepted - 1)
					}
				}
			if (action.op === "flush") void watchFlush(queue.forceFlush())
			if (action.op === "shutdown") {
				if (shutdown === "no") shutdown = "asked"
				void watchFlush(queue.shutdown()).then(() => {
					shutdown = "done"
				})
			}
			return null
		},
		observe: (): Snapshot => ({
			accepted,
			exported: exported.length,
			repeatedOrReordered: exported.some((item, index) => item !== index),
			flushedEarly,
			exporterClosedEarly,
			shutdown,
			idleMs,
		}),
	}
}

const actions = g.frequency<Action>(
	[4, g.object({ op: g.constant("add" as const), count: g.element([1, 2, 511, 512, 513] as const) })],
	[2, g.object({ op: g.constant("flush" as const) })],
	[1, g.object({ op: g.constant("shutdown" as const) })],
	[
		2,
		g.object({
			op: g.constant("network" as const),
			network: g.element(["ok", "slow", "fails", "silent", "throws"] as const),
		}),
	],
	[
		4,
		g.object({
			op: g.constant("wait" as const),
			ms: g.element([1, 20, 999, 1_000, 5_000, 30_000, 130_000] as const),
		}),
	],
)

const id = "sdk-batch-queue"

export default test({
	id,
	bug: "double-add",
	maxSteps: 20,
	hosts: {
		app: host<ReturnType<typeof open>, Action, null, Snapshot>({
			clock: "virtual",
			open: ({ bug, seed }) => open(bug, seed % 2n === 0n),
			act: (app, action, { clock }) => app.act(action, (ms) => clock?.advanceMs(ms)),
			observe: (app) => app.observe(),
		}),
	},
	// 2,048 items may wait at once, and past that the queue refuses more by design.
	choices: (w) =>
		w.snapshots.app.accepted - w.snapshots.app.exported > 1_500
			? [generated("Flush", g.constant<Action>({ op: "flush" }))]
			: [generated("Next", actions)],
	act: (w, action: Action) => {
		w.hosts.app.send(action)
	},
	check(w) {
		const app = w.snapshots.app
		if (app.repeatedOrReordered) fail(`${id}.order`, "an item was exported twice or out of order")
		if (app.flushedEarly) fail(`${id}.early-flush`, "a flush settled before the items it covers")
		if (app.exporterClosedEarly) fail(`${id}.early-close`, "the exporter closed under an open export")
		// Four batches at most wait on each other's timeout; two minutes covers any backlog.
		if (app.idleMs > 120_000 && app.exported < app.accepted)
			fail(`${id}.lost`, `${app.accepted - app.exported} items never reached the exporter`)
		if (app.idleMs > 60_000 && app.shutdown === "asked") fail(`${id}.stuck`, "shutdown never settled")
	},
})

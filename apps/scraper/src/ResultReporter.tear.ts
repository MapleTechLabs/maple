import { fail, g, generated, knownBug, test } from "@maple/oracle/simulation"
import * as Oracle from "@maple/oracle/simulation"
import { Array as Arr, Effect, Fiber, Logger, Metric, Number as Num } from "effect"
import { ApiRequestError } from "./ApiClient"
import { makeBatchReporter, REPORT_BATCH_SIZE } from "./ResultReporter"

// One reporter's whole life per step: results arrive while the API is up or down, then the process
// is told to stop. The API refuses (400) any batch holding a poison result. A result is accounted
// for once the API took it or refused a batch that held it. If the API answers at shutdown, every
// recorded result is accounted for, whatever moment the interrupt lands on.
const POST_MS = 10

interface Result {
	readonly id: number
	readonly poison: boolean
}
interface Phase {
	readonly api: "up" | "down"
	readonly count: number
	readonly poison: boolean
	readonly waitMs: number
}
interface Life {
	readonly phases: ReadonlyArray<Phase>
	/** Scheduler turns between the last result and the interrupt. */
	readonly yields: number
}
interface Reply {
	/** Ids recorded before the interrupt that the API neither took nor refused. */
	readonly missing: ReadonlyArray<number>
	readonly recorded: number
	/** Whether the API refused a batch of the shutdown flush. */
	readonly refusedAtStop: boolean
	readonly outOfOrder: boolean
	readonly sentTwiceBeforeStop: boolean
}

const yieldTimes = (times: number) =>
	Effect.forEach(Array.from({ length: times }), () => Effect.yieldNow, { discard: true })

const live = (bug: string | undefined, { phases, yields }: Life) =>
	Effect.gen(function* () {
		let api: Phase["api"] = "up"
		let recorded = 0
		const taken: number[] = []
		const refused = new Set<number>()
		const reporter = yield* makeBatchReporter<Result>({
			deliver: (batch) =>
				Effect.gen(function* () {
					yield* Effect.sleep(POST_MS)
					if (api === "down") return yield* new ApiRequestError({ message: "down", status: 503 })
					if (Arr.some(batch, (result) => result.poison)) {
						for (const { id } of batch) refused.add(id)
						return yield* new ApiRequestError({ message: "refused", status: 400 })
					}
					for (const { id } of batch) taken.push(id)
					// The planted fault: every batch goes out twice.
					if (bug === "double-send") for (const { id } of batch) taken.push(id)
				}),
			gauge: Metric.gauge("tear.pending"),
			spanName: "deliver",
			shutdownSpanName: "shutdown",
			noun: "results",
		})
		const loop = yield* Effect.forkChild(reporter.run)
		const record = (poison: boolean) =>
			Effect.suspend(() => {
				const id = recorded
				recorded = Num.increment(recorded)
				return reporter.record({ id, poison })
			})
		yield* Effect.forEach(
			phases,
			(phase) =>
				Effect.gen(function* () {
					api = phase.api
					yield* Effect.forEach(
						Array.from({ length: phase.count }, (_, index) => phase.poison && index === 0),
						record,
						{ discard: true },
					)
					if (phase.waitMs > 0) yield* Effect.sleep(phase.waitMs)
				}),
			{ discard: true },
		)
		// The API is back for the shutdown flush: nothing excuses a loss.
		api = "up"
		yield* yieldTimes(yields)
		const beforeStop = [...taken]
		const refusedBeforeStop = refused.size
		yield* Fiber.interrupt(loop)
		const seen = new Set(taken)
		return {
			recorded,
			refusedAtStop: refused.size > refusedBeforeStop,
			missing: Arr.filter(
				Array.from({ length: recorded }, (_, id) => id),
				(id) => !seen.has(id) && !refused.has(id),
			).slice(0, 3),
			outOfOrder: Arr.some(
				beforeStop,
				(id, index) => index > 0 && id < (beforeStop[Num.decrement(index)] ?? 0),
			),
			sentTwiceBeforeStop: new Set(beforeStop).size !== beforeStop.length,
		}
	}).pipe(Effect.provideService(Logger.CurrentLoggers, new Set()))

const reporterHost = Oracle.effectHost({
	open: (bug) => bug,
	maxOpsBeforeYield: 8,
	run: (bug, life: Life) => live(bug, life),
	observe: () => null,
})

const lives = g.object({
	phases: g.array(
		g.object({
			api: g.element(["up", "down"] as const),
			count: g.element([0, 1, 2, REPORT_BATCH_SIZE, Num.increment(REPORT_BATCH_SIZE)] as const),
			poison: g.element([false, false, true] as const),
			waitMs: g.element([0, 5, 1000, 10_010] as const),
		}),
		{ maxLen: 3 },
	),
	yields: g.int(0, 12),
})

const id = "result-reporter"

export default test({
	id,
	bug: "double-send",
	maxSteps: 1,
	hosts: { app: reporterHost },
	choices: () => [generated("Life", lives)],
	act: (w, life: Life) => {
		w.hosts.app.send(life)
	},
	reply(_w, _sent, reply) {
		const { missing, refusedAtStop, outOfOrder, sentTwiceBeforeStop } = reply as Reply
		if (outOfOrder) fail(`${id}.order`, "results reached the API out of order")
		if (sentTwiceBeforeStop) fail(`${id}.repeated`, "the API took a result twice while running")
		// One refused batch ends the shutdown flush, so healthy results queued behind it are dropped.
		if (missing.length > 0 && refusedAtStop) knownBug(`${id}.lost-behind-refusal`)
		// An interrupt between taking a batch and guarding its delivery drops that batch, unlogged.
		if (missing.length > 0) knownBug(`${id}.lost-in-handoff`)
	},
})

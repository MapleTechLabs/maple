import { fail, g, generated, test } from "@maple/oracle/simulation"
import {
	QUERY_ENGINE_BATCH_MAX,
	type QueryEngineBatchOutcome,
	QueryEngineExecuteRequest,
} from "@maple/domain/query-engine"
import * as Oracle from "@maple/oracle/simulation"
import { Array as Arr, Effect, Fiber, Number as Num, Option, String as Str } from "effect"
import { makeExecuteBatcher } from "./execute-batcher"

// Dashboard tiles ask for queries in waves and may be unmounted at any moment. Each tile that stays
// gets the answer to its own query, no query goes out twice and no batch is over the cap.
const WINDOW_MS = 15
const STUCK_MS = 60_000

interface Wave {
	readonly tiles: number
	readonly alone: boolean
	/** Tiles of this wave unmounted after the wave's wait. */
	readonly unmount: number
	readonly yields: number
	readonly waitMs: number
	readonly answer: "ok" | "fails" | "dies" | "short"
}
type Outcome = "own" | "other" | "failed" | "failed-though-sent" | "interrupted" | "stuck"
interface Reply {
	readonly outcomes: ReadonlyArray<Outcome>
	readonly sentTwice: boolean
	readonly overCap: boolean
}

/** The query's own number travels in its start time, and its answer echoes it. */
const request = (n: number) =>
	new QueryEngineExecuteRequest({
		startTime: `2026-08-01 00:00:${Str.padStart(2, "0")(String(n))}`,
		endTime: "2026-08-01 01:00:00",
		query: { kind: "count", source: "logs" },
	})
const numberOf = ({ startTime }: QueryEngineExecuteRequest) => Number(Str.slice(17, 19)(startTime))

const visit = (bug: string | undefined, waves: ReadonlyArray<Wave>) =>
	Effect.scoped(
		Effect.gen(function* () {
			const sent: number[] = []
			/** Queries whose send failed, or answered without them. */
			const unanswered = new Set<number>()
			let overCap = false
			let answer: Wave["answer"] = "ok"
			const batcher = yield* makeExecuteBatcher<"down">((requests) =>
				Effect.gen(function* () {
					const mode = answer
					const numbers = Arr.map(requests, numberOf)
					sent.push(...numbers)
					overCap ||= requests.length > QUERY_ENGINE_BATCH_MAX
					const lost = mode === "ok" ? [] : mode === "short" ? Arr.takeRight(numbers, 1) : numbers
					for (const n of lost) unanswered.add(n)
					yield* Effect.sleep(20)
					if (mode === "fails") return yield* Effect.fail("down" as const)
					// A rejection nobody typed is a defect.
					if (mode === "dies")
						return yield* Effect.promise(() => Promise.reject(new Error("decoder blew up")))
					const outcomes = Arr.map(numbers, (total): QueryEngineBatchOutcome => ({
						outcome: "success",
						result: { kind: "count", source: "logs", data: { total } },
					}))
					// The planted fault: the server answers a batch in its own order.
					if (bug === "unordered") outcomes.reverse()
					return mode === "short" ? Arr.dropRight(outcomes, 1) : outcomes
				}),
			)
			let issued = 0
			const staying: Array<Fiber.Fiber<Outcome>> = []
			const show = Effect.fnUntraced(function* (wave: Wave) {
				answer = wave.answer
				const tiles = yield* Effect.forEach(Array.from({ length: wave.tiles }), () => {
					const n = issued
					issued = Num.increment(issued)
					const ask = wave.alone ? batcher.executeAlone(request(n)) : batcher.enqueue(request(n))
					return Effect.forkDetach(
						ask.pipe(
							Effect.timeoutOption(STUCK_MS),
							Effect.matchCause({
								onSuccess: (reply): Outcome =>
									Option.match(reply, {
										onNone: () => "stuck",
										onSome: ({ result }) =>
											result.kind === "count" && result.data.total === n
												? "own"
												: "other",
									}),
								onFailure: (cause): Outcome =>
									Arr.some(cause.reasons, (reason) => reason._tag === "Fail")
										? unanswered.has(n)
											? "failed"
											: "failed-though-sent"
										: "interrupted",
							}),
						),
					)
				})
				yield* Effect.forEach(Array.from({ length: wave.yields }), () => Effect.yieldNow, {
					discard: true,
				})
				if (wave.waitMs > 0) yield* Effect.sleep(wave.waitMs)
				yield* Effect.forEach(Arr.take(tiles, wave.unmount), Fiber.interrupt, {
					discard: true,
					concurrency: "unbounded",
				})
				staying.push(...Arr.drop(tiles, wave.unmount))
			})
			yield* Effect.forEach(waves, show, { discard: true })
			const outcomes = yield* Effect.forEach(staying, Fiber.join)
			return {
				outcomes,
				sentTwice: new Set(sent).size !== sent.length,
				overCap,
			} satisfies Reply
		}),
	)

const page = Oracle.effectHost({
	open: (bug) => bug,
	maxOpsBeforeYield: 8,
	run: (bug, waves: ReadonlyArray<Wave>) => visit(bug, waves),
	observe: () => null,
})

const visits = g.array(
	g.object({
		tiles: g.int(0, 6),
		alone: g.element([false, false, false, true] as const),
		unmount: g.int(0, 3),
		yields: g.int(0, 6),
		waitMs: g.element([0, 5, WINDOW_MS, Num.sum(WINDOW_MS, 5)] as const),
		answer: g.element(["ok", "ok", "fails", "dies", "short"] as const),
	}),
	{ maxLen: 4 },
)

const id = "execute-batcher"

export default test({
	id,
	bug: "unordered",
	maxSteps: 1,
	hosts: { app: page },
	choices: () => [generated("Visit", visits)],
	act: (w, waves: ReadonlyArray<Wave>) => {
		w.hosts.app.send(waves)
	},
	reply(_w, _sent, reply) {
		const { outcomes, sentTwice, overCap } = reply as Reply
		if (sentTwice) fail(`${id}.sent-twice`, "one query went out in two batches")
		if (overCap) fail(`${id}.over-cap`, "a batch was over the cap")
		for (const outcome of outcomes) {
			if (outcome === "stuck") fail(`${id}.stuck`, "a mounted tile waits forever")
			if (outcome === "interrupted") fail(`${id}.interrupted`, "a mounted tile was interrupted")
			if (outcome === "other") fail(`${id}.other-answer`, "a tile got another query's answer")
			if (outcome === "failed-though-sent") fail(`${id}.failed`, "a tile failed though its send worked")
		}
	},
})

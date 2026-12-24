import { fail, g, generated, test } from "@maple/oracle/simulation"
import { EdgeCacheService, makeEdgeCacheService, makeMemoryBackend } from "@maple/cache"
import { WarehouseUpstreamError } from "@maple/domain/http/warehouse-errors"
import * as Oracle from "@maple/oracle/simulation"
import { ManagedReadGuard } from "@maple/query-engine/execution"
import { Array as Arr, Clock, Effect, Fiber, Number as Num, Option } from "effect"
import { withManagedReadCircuit } from "./managed-read-circuit"

// One alerting lane reads for many orgs while the warehouse gateway goes down and comes back.
// Reads overlap and some are cancelled. Whatever the order: at most one probe runs at a time, a
// paused lane sends nothing but probes, a paused read fails at once, a read that ran returns its
// own result, and once the gateway is back a lane recovers with its next probe.
const COOLDOWN_MS = 30_000
const STUCK_MS = 600_000

interface Read {
	readonly org: number
	readonly startMs: number
	readonly takesMs: number
	readonly cancelAfterMs: number | null
}
interface Wave {
	readonly up: boolean
	readonly reads: ReadonlyArray<Read>
	readonly waitMs: number
}
interface Reply {
	readonly overlappingProbes: boolean
	readonly wrongResult: number
	readonly stuck: number
	/** Ordinary reads that arrived after a refusal, with no probe in between, and still ran. */
	readonly leaked: number
	/** Whether three orgs' failures in a row paused the lane for the next read. */
	readonly tripped: boolean
	readonly recovered: boolean
}

const lane = (bug: string | undefined, waves: ReadonlyArray<Wave>) =>
	Effect.gen(function* () {
		const installed = yield* ManagedReadGuard
		const guard = Option.getOrThrow(Option.fromUndefinedOr(installed))
		let up = true
		const outage = new WarehouseUpstreamError({ pipeName: "p", message: "gateway", upstreamStatus: 503 })
		let probing = 0
		let overlappingProbes = false
		let wrongResult = 0
		let leaked = 0
		/** Set by a read that was refused: until then the lane is known to be paused. */
		let refusedAt = 0
		let probedSinceRefusal = false
		const read = (plan: Read) =>
			Effect.gen(function* () {
				if (plan.startMs > 0) yield* Effect.sleep(plan.startMs)
				let answer: "none" | "ok" | "down" = "none"
				let counted = false
				const arrivedAt = yield* Clock.currentTimeMillis
				const result = yield* Effect.exit(
					guard("gateway", `org_${plan.org}`, "p", (probe) =>
						Effect.gen(function* () {
							if (probe) {
								probedSinceRefusal = true
								overlappingProbes ||= probing > 0
								probing = Num.increment(probing)
								counted = true
							} else if (arrivedAt > refusedAt && refusedAt > 0 && !probedSinceRefusal)
								leaked = Num.increment(leaked)
							const mine = up
							if (plan.takesMs > 0) yield* Effect.sleep(plan.takesMs)
							answer = mine ? "ok" : "down"
							if (mine) return plan.org
							return yield* outage
						}).pipe(
							Effect.ensuring(
								Effect.sync(() => {
									if (counted) probing = Num.subtract(probing, 1)
								}),
							),
						),
					),
				)
				if (answer === "none") {
					refusedAt = yield* Clock.currentTimeMillis
					probedSinceRefusal = false
					// A refused read must have failed; it never ran, so it has no value to give.
					if (result._tag === "Success") wrongResult = Num.increment(wrongResult)
				} else if ((answer === "ok") !== (result._tag === "Success"))
					wrongResult = Num.increment(wrongResult)
				else if (result._tag === "Success" && result.value !== plan.org)
					wrongResult = Num.increment(wrongResult)
			})
		const fibers: Array<Fiber.Fiber<Option.Option<void>>> = []
		const begin = (plan: Read) =>
			Effect.gen(function* () {
				const fiber = yield* Effect.forkDetach(read(plan).pipe(Effect.timeoutOption(STUCK_MS)))
				if (plan.cancelAfterMs === null) fibers.push(fiber)
				else
					yield* Effect.forkDetach(
						Effect.sleep(Num.sum(plan.startMs, plan.cancelAfterMs)).pipe(
							Effect.andThen(Fiber.interrupt(fiber)),
						),
					)
			})
		yield* Effect.forEach(
			waves,
			(wave) =>
				Effect.gen(function* () {
					up = wave.up
					yield* Effect.forEach(wave.reads, begin, { discard: true })
					if (wave.waitMs > 0) yield* Effect.sleep(wave.waitMs)
				}),
			{ discard: true },
		)
		const settled = yield* Effect.forEach(fibers, Fiber.join)
		/** One read on its own: whether it reached the gateway, and as a probe. */
		const alone = (org: string) =>
			Effect.gen(function* () {
				const sent: Array<"ordinary" | "probe"> = []
				yield* Effect.exit(
					guard("gateway", org, "p", (probe) =>
						Effect.suspend(() => {
							sent.push(probe ? "probe" : "ordinary")
							return up ? Effect.void : Effect.fail(outage)
						}),
					),
				)
				return sent[0] ?? "refused"
			})
		up = false
		yield* Effect.forEach(["org_a", "org_b", "org_c"], alone, { discard: true })
		const tripped = (yield* alone("org_d")) === "refused"
		// The planted fault: the gateway never comes back.
		up = bug !== "stays-down"
		// Past the last cooldown one read probes and closes the circuit; the next is ordinary.
		yield* Effect.sleep(Num.multiply(2, COOLDOWN_MS))
		yield* alone("org_x")
		const after = yield* alone("org_y")
		return {
			overlappingProbes,
			wrongResult,
			stuck: Arr.filter(settled, Option.isNone).length,
			leaked,
			tripped,
			recovered: after === "ordinary",
		} satisfies Reply
	}).pipe(
		withManagedReadCircuit,
		Effect.provideService(EdgeCacheService, makeEdgeCacheService(makeMemoryBackend())),
	)

const circuit = Oracle.effectHost({
	open: (bug) => bug,
	maxOpsBeforeYield: 16,
	run: (bug, waves: ReadonlyArray<Wave>) => lane(bug, waves),
	observe: () => null,
})

const plans = g.array(
	g.object({
		up: g.element([true, false, false] as const),
		reads: g.array(
			g.object({
				org: g.int(0, 4),
				startMs: g.element([0, 0, 5, 50] as const),
				takesMs: g.element([0, 5, 50, 200] as const),
				cancelAfterMs: g.element([null, null, null, 0, 5, 60] as const),
			}),
			{ maxLen: 6 },
		),
		waitMs: g.element([0, 10, 5_000, COOLDOWN_MS, Num.increment(COOLDOWN_MS)] as const),
	}),
	{ maxLen: 4 },
)

const id = "managed-read-circuit"

export default test({
	id,
	bug: "stays-down",
	maxSteps: 1,
	hosts: { app: circuit },
	choices: () => [generated("Lane", plans)],
	act: (w, waves: ReadonlyArray<Wave>) => {
		w.hosts.app.send(waves)
	},
	reply(_w, _sent, reply) {
		const { overlappingProbes, wrongResult, stuck, leaked, tripped, recovered } = reply as Reply
		if (overlappingProbes) fail(`${id}.two-probes`, "two probes ran at once")
		if (wrongResult > 0) fail(`${id}.wrong-result`, `${wrongResult} reads got a result not their own`)
		if (stuck > 0) fail(`${id}.stuck`, `${stuck} reads never settled`)
		if (leaked > 0) fail(`${id}.leaked`, `${leaked} ordinary reads ran on a paused lane`)
		if (!tripped) fail(`${id}.not-tripped`, "three orgs failed in a row and the lane kept reading")
		if (!recovered) fail(`${id}.not-recovered`, "the lane stayed paused with the gateway up")
	},
})

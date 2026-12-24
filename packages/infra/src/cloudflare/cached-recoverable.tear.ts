import { fail, knownBug, test } from "@maple/oracle/simulation"
import * as Oracle from "@maple/oracle/simulation"
import { Array as Arr, Effect, Fiber, Number as Num, Option } from "effect"
import { cachedRecoverable } from "./cached-recoverable"

// Several requests of one isolate need the same cold build. One of them may be cancelled while the
// build runs, and the build may fail. Whatever happens to one request, the others only ever see
// the build's own result, and none waits forever.
const BUILD_MS = 20
/** Far past any build; a caller still waiting then is stuck. */
const STUCK_MS = 60_000

type Outcome = "built" | "failed" | "interrupted" | "stuck"

interface Burst {
	readonly callers: number
	/** The caller cancelled, by arrival order, or none. */
	readonly cancelled: number | null
	/** Scheduler turns the cancelled caller gets first; with `midBuild`, half the build passes too. */
	readonly yields: number
	readonly midBuild: boolean
	readonly buildFails: boolean
	/** Operations each caller runs first, so a scheduler yield can fall on any operation of the cache. */
	readonly offset: number
}

const yieldTimes = (times: number) =>
	Effect.forEach(Array.from({ length: times }), () => Effect.yieldNow, { discard: true })

const pad = (operations: number) =>
	Effect.forEach(Array.from({ length: operations }), () => Effect.void, { discard: true })

const outcomeOf = (caller: Effect.Effect<string, string>): Effect.Effect<Outcome> =>
	caller.pipe(
		Effect.timeoutOption(STUCK_MS),
		Effect.matchCause({
			onSuccess: (built): Outcome => (Option.isSome(built) ? "built" : "stuck"),
			onFailure: (cause): Outcome =>
				Arr.some(cause.reasons, (reason) => reason._tag === "Fail") ? "failed" : "interrupted",
		}),
	)

const isolate = Oracle.effectHost({
	open: (bug) => ({ sticky: bug === "sticky-failure" }),
	maxOpsBeforeYield: 4,
	run: (app, action: { Burst: Burst }) =>
		Effect.gen(function* () {
			const { callers, cancelled, yields, midBuild, buildFails, offset } = action.Burst
			let builds = 0
			const build = Effect.suspend(() => {
				builds = Num.increment(builds)
				const first = builds === 1
				return Effect.sleep(BUILD_MS).pipe(
					Effect.andThen(
						first && buildFails ? Effect.fail("binding down") : Effect.succeed("graph"),
					),
				)
			})
			const cached = yield* app.sticky ? Effect.cached(build) : cachedRecoverable(build)
			const fibers = yield* Effect.forEach(Arr.range(1, callers), () =>
				Effect.forkChild(Effect.andThen(pad(offset), outcomeOf(cached))),
			)
			yield* yieldTimes(yields)
			if (midBuild) yield* Effect.sleep(Num.divideUnsafe(BUILD_MS, 2))
			const victim = cancelled === null ? undefined : fibers[cancelled]
			if (victim !== undefined) yield* Fiber.interrupt(victim)
			const survivors = yield* Effect.forEach(
				Arr.filter(fibers, (fiber) => fiber !== victim),
				Fiber.join,
			)
			// Failures are forgotten and successes kept, so a later request always gets the graph.
			const later = yield* outcomeOf(cached)
			return { survivors, later }
		}),
	observe: () => null,
})

const bursts: ReadonlyArray<Burst> = Arr.flatMap([2, 3], (callers) =>
	Arr.flatMap([null, 0, 1], (cancelled) =>
		Arr.flatMap([0, 1, 2, 3, 5, 8], (yields) =>
			Arr.flatMap([false, true], (midBuild) =>
				Arr.flatMap([false, true], (buildFails) =>
					Arr.map([0, 1, 2, 3], (offset) => ({
						callers,
						cancelled,
						yields,
						midBuild,
						buildFails,
						offset,
					})),
				),
			),
		),
	),
)

const id = "isolate-build"

export default test({
	id,
	bug: "sticky-failure",
	maxSteps: 4,
	hosts: { app: isolate },
	choices: () => Arr.map(bursts, (Burst) => Oracle.choice({ Burst })),
	act: (w, action: { Burst: Burst }) => {
		w.hosts.app.send(action)
	},
	reply(_w, sent, reply) {
		const { survivors, later } = reply as { survivors: ReadonlyArray<Outcome>; later: Outcome }
		const { buildFails, cancelled } = sent.action.Burst
		for (const outcome of survivors) {
			// The first caller runs the build. Cancelled between publishing it and guarding it, it never
			// settles, and every later request of the isolate waits on it.
			if (outcome === "stuck" && cancelled !== null) knownBug(`${id}.survivor-stuck`)
			// Cancelled while it builds, its interrupt becomes every waiter's result.
			if (outcome === "interrupted" && cancelled !== null) knownBug(`${id}.survivor-interrupted`)
			if (outcome === "stuck" || outcome === "interrupted")
				fail(`${id}.${outcome}`, "nobody was cancelled")
			if (outcome === "failed" && !buildFails) fail(`${id}.survivor-failed`, "no build failed")
		}
		if (later === "stuck" && cancelled !== null) knownBug(`${id}.survivor-stuck`)
		if (later !== "built") fail(`${id}.later-request`, `a request after the burst was ${later}`)
	},
})

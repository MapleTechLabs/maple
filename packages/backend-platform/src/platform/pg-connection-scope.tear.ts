import { fail, g, generated, knownBug, test } from "@maple/oracle/simulation"
import type { MapleDb } from "@maple/db/client"
import * as Oracle from "@maple/oracle/simulation"
import { Array as Arr, Effect, Fiber, Number as Num, Option } from "effect"
import { makePgConnectionScope } from "./pg-connection-scope"

// One invocation's calls race each other, their own cancellation and the invocation's end. At most
// one pool is ever open, every opened pool is closed by the end, no statement starts on a pool that
// is closing or closed, and no call waits forever.
const STUCK_MS = 60_000

interface Call {
	readonly delayYields: number
	readonly statementMs: number
	readonly cancelled: boolean
}
interface Invocation {
	readonly calls: ReadonlyArray<Call>
	readonly late: number
	readonly closeYields: number
	readonly closeMs: number
	readonly closers: number
	readonly openMs: number
}
interface Reply {
	readonly opened: number
	readonly closed: number
	readonly startedAfterClose: number
	readonly stuck: number
	readonly lateRan: number
}

const yieldTimes = (times: number) =>
	Effect.forEach(Array.from({ length: times }), () => Effect.yieldNow, { discard: true })

const invoke = (bug: string | undefined, plan: Invocation) =>
	Effect.gen(function* () {
		let opened = 0
		let closed = 0
		let startedAfterClose = 0
		let lateRan = 0
		const makeScope = () =>
			makePgConnectionScope("postgres://tear", undefined, {
				openDb: Effect.acquireRelease(
					Effect.gen(function* () {
						if (plan.openMs > 0) yield* Effect.sleep(plan.openMs)
						opened = Num.increment(opened)
						// Never queried: the statements below are the test's own.
						return {} as MapleDb
					}),
					() =>
						Effect.sync(() => {
							closed = Num.increment(closed)
						}),
				),
			})
		const shared = makeScope()
		const scopes = [shared]
		const scopeOf = () => {
			if (bug !== "pool-per-call") return shared
			// The planted fault: every call dials its own pool.
			const own = makeScope()
			scopes.push(own)
			return own
		}
		const statement = (ms: number) => () =>
			Effect.gen(function* () {
				if (closed > 0) startedAfterClose = Num.increment(startedAfterClose)
				if (ms > 0) yield* Effect.sleep(ms)
			})
		/** Whether the call was still going after a minute, however it ended before that. */
		const isStuck = <A, E>(call: Effect.Effect<A, E>) =>
			Effect.exit(call).pipe(Effect.timeoutOption(STUCK_MS), Effect.map(Option.isNone))
		const fibers = yield* Effect.forEach(plan.calls, (call) =>
			Effect.forkChild(
				yieldTimes(call.delayYields).pipe(
					Effect.andThen(isStuck(scopeOf().run(statement(call.statementMs)))),
				),
			),
		)
		yield* yieldTimes(plan.closeYields)
		yield* Effect.forEach(
			Arr.filter(fibers, (_, index) => plan.calls[index]?.cancelled === true),
			(fiber) => Effect.forkChild(Fiber.interrupt(fiber)),
			{ discard: true },
		)
		if (plan.closeMs > 0) yield* Effect.sleep(plan.closeMs)
		const closing = yield* Effect.forEach(Array.from({ length: plan.closers }), () =>
			Effect.forkChild(isStuck(Effect.forEach(scopes, (scope) => scope.close, { discard: true }))),
		)
		const closers = yield* Effect.forEach(closing, Fiber.join)
		const late = yield* Effect.forEach(Array.from({ length: plan.late }), () =>
			isStuck(
				shared.run(() =>
					Effect.sync(() => {
						lateRan = Num.increment(lateRan)
					}),
				),
			),
		)
		const calls = yield* Effect.forEach(
			Arr.filter(fibers, (_, index) => plan.calls[index]?.cancelled !== true),
			Fiber.join,
		)
		yield* Effect.forEach(fibers, Fiber.await, { discard: true })
		return {
			opened,
			closed,
			startedAfterClose,
			stuck: Arr.filter([...closers, ...late, ...calls], (stuck) => stuck).length,
			lateRan,
		} satisfies Reply
	})

const worker = Oracle.effectHost({
	open: (bug) => bug,
	maxOpsBeforeYield: 6,
	run: (bug, plan: Invocation) => invoke(bug, plan),
	observe: () => null,
})

const invocations = g.object({
	calls: g.array(
		g.object({
			delayYields: g.int(0, 10),
			statementMs: g.element([0, 0, 5] as const),
			cancelled: g.element([false, false, true] as const),
		}),
		{ maxLen: 4 },
	),
	late: g.int(0, 1),
	closeYields: g.int(0, 20),
	closeMs: g.element([0, 0, 3, 20] as const),
	closers: g.int(1, 2),
	openMs: g.element([0, 0, 4] as const),
})

const id = "pg-connection-scope"

export default test({
	id,
	bug: "pool-per-call",
	maxSteps: 1,
	hosts: { app: worker },
	choices: () => [generated("Invocation", invocations)],
	act: (w, plan: Invocation) => {
		w.hosts.app.send(plan)
	},
	reply(_w, _sent, reply) {
		const { opened, closed, startedAfterClose, stuck, lateRan } = reply as Reply
		if (opened > 1) fail(`${id}.second-pool`, `${opened} pools were opened`)
		if (closed !== opened) fail(`${id}.leaked-pool`, `${opened} opened, ${closed} closed`)
		if (stuck > 0) fail(`${id}.stuck`, `${stuck} calls never settled`)
		if (lateRan > 0) fail(`${id}.late-call`, "a call made after close ran")
		// `run` leaves the gate before it starts the statement, so a close can end the pool in between.
		if (startedAfterClose > 0) knownBug(`${id}.closed-pool`)
	},
})

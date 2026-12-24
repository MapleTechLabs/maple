import { fail, g, generated, knownBug, test } from "@maple/oracle/simulation"
import * as Oracle from "@maple/oracle/simulation"
import { Array as Arr, Effect, Exit, Fiber, Number as Num, Option, Scope, String as Str } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { make } from "./events"

// One client's whole life per step: events are tracked while the gateway answers, refuses or hangs,
// the app flushes by hand and may give up on it, then the scope closes. While the gateway answers,
// every tracked event is posted exactly once and in order. Closing always ends.
const POST_MS = 30
const FLUSH_INTERVAL_MS = 5_000
/** A close still running after this is stuck: ten minutes of virtual time. */
const CLOSE_LIMIT_MS = 600_000

type Gateway = "up" | "refuses" | "hangs"
interface Phase {
	readonly gateway: Gateway
	readonly count: number
	readonly flush: "none" | "wait" | "give-up"
	readonly waitMs: number
}
interface Life {
	readonly phases: ReadonlyArray<Phase>
	readonly yields: number
}
interface Reply {
	/** Whether the gateway answered every post of this life. */
	readonly healthy: boolean
	readonly hung: boolean
	readonly gaveUp: boolean
	readonly closed: boolean
	readonly missing: number
	readonly repeated: number
	readonly outOfOrder: boolean
}

const live = (bug: string | undefined, { phases, yields }: Life) =>
	Effect.gen(function* () {
		let gateway: Gateway = "up"
		const posted: number[] = []
		const client = HttpClient.make((request) =>
			Effect.gen(function* () {
				const answer = gateway
				const body = request.body
				const text = body._tag === "Uint8Array" ? new TextDecoder().decode(body.body) : ""
				yield* answer === "hangs" ? Effect.never : Effect.sleep(POST_MS)
				const status = answer === "refuses" ? 503 : 200
				if (status === 200)
					for (const line of Str.split("\n")(text)) {
						const match = /"name":"e(\d+)"/.exec(line)
						if (match !== null) posted.push(Number(match[1]))
					}
				return HttpClientResponse.fromWeb(request, new Response(null, { status }))
			}),
		)
		const scope = yield* Scope.make()
		const events = yield* make({
			serviceName: "billing",
			endpoint: "https://ingest.test",
			ingestKey: "secret",
			flushInterval: FLUSH_INTERVAL_MS,
			maxBatchSize: 3,
		}).pipe(Scope.provide(scope), Effect.provideService(HttpClient.HttpClient, client))
		let tracked = 0
		const trackNext = Effect.suspend(() => {
			const track = events.track(`e${tracked}`)
			tracked = Num.increment(tracked)
			// The planted fault: the app's retry tracks every event twice.
			return bug === "double-track" ? Effect.andThen(track, track) : track
		})
		const pass = Effect.fnUntraced(function* (phase: Phase) {
			gateway = phase.gateway
			yield* Effect.forEach(Array.from({ length: phase.count }), () => trackNext, { discard: true })
			if (phase.flush === "give-up")
				yield* events.flush.pipe(Effect.timeoutOption(Num.divideUnsafe(POST_MS, 2)))
			// A hung gateway holds a waited flush for as long as it hangs; the app would not come back.
			if (phase.flush === "wait" && gateway !== "hangs")
				yield* events.flush.pipe(Effect.timeoutOption(CLOSE_LIMIT_MS))
			if (phase.waitMs > 0) yield* Effect.sleep(phase.waitMs)
		})
		yield* Effect.forEach(phases, pass, { discard: true })
		yield* Effect.forEach(Array.from({ length: yields }), () => Effect.yieldNow, { discard: true })
		const closing = yield* Effect.forkDetach(Scope.close(scope, Exit.void))
		const closed = yield* Fiber.join(closing).pipe(Effect.timeoutOption(CLOSE_LIMIT_MS))
		const seen = new Set(posted)
		return {
			healthy: Arr.every(phases, (phase) => phase.gateway === "up"),
			hung: Arr.some(phases, (phase) => phase.gateway === "hangs"),
			gaveUp: Arr.some(phases, (phase) => phase.flush === "give-up"),
			closed: Option.isSome(closed),
			missing: Num.subtract(tracked, seen.size),
			repeated: Num.subtract(posted.length, seen.size),
			outOfOrder: Arr.some(posted, (n, index) => index > 0 && n < (posted[Num.decrement(index)] ?? 0)),
		} satisfies Reply
	})

const events = Oracle.effectHost({
	open: (bug) => bug,
	maxOpsBeforeYield: 8,
	run: (bug, life: Life) => live(bug, life),
	observe: () => null,
})

const lives = g.object({
	phases: g.array(
		g.object({
			gateway: g.element(["up", "up", "up", "refuses", "hangs"] as const),
			count: g.int(0, 5),
			flush: g.element(["none", "wait", "give-up"] as const),
			waitMs: g.element([0, 10, POST_MS, FLUSH_INTERVAL_MS, Num.sum(FLUSH_INTERVAL_MS, 10)] as const),
		}),
		{ maxLen: 3 },
	),
	yields: g.int(0, 8),
})

const id = "product-events"

export default test({
	id,
	bug: "double-track",
	maxSteps: 1,
	hosts: { app: events },
	choices: () => [generated("Life", lives)],
	act: (w, life: Life) => {
		w.hosts.app.send(life)
	},
	reply(_w, _sent, reply) {
		const { healthy, hung, gaveUp, closed, missing, repeated, outOfOrder } = reply as Reply
		if (repeated > 0) fail(`${id}.repeated`, `${repeated} events were posted twice`)
		if (outOfOrder) fail(`${id}.order`, "events were posted out of order")
		// The POST has no deadline, so a gateway that never answers holds the flush permit, and close with it.
		if (!closed && hung) knownBug(`${id}.close-stuck`)
		if (!closed) fail(`${id}.close-stuck-healthy`, "closing the scope never ended")
		// A flush takes the buffer before it posts, so cancelling the flush drops what it took, unwarned.
		if (healthy && missing > 0 && gaveUp) knownBug(`${id}.lost-by-cancelled-flush`)
		if (healthy && missing > 0) fail(`${id}.lost`, `${missing} events never posted`)
	},
})

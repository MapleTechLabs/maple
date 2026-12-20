import { describe, it } from "@effect/vitest"
import { Effect, Exit, Fiber, Layer, Logger, References, Scope, Array as Arr } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { makeSpanTimeline, type SpanTimeline } from "../shared/span-timeline"
import { expect, vi } from "vitest"
import {
	type InspectorModule,
	type InspectorSession,
	PROFILER_SETUP_TIMEOUT,
	PROFILES_PATH,
	type ProfilerLayerOptions,
	profilerLayer,
} from "./profiling.js"

const frame = (functionName: string) => ({ functionName, url: "file:///app/server.js", lineNumber: 3 })

const nodes = [
	{ id: 1, callFrame: frame("(root)"), children: [2, 3] },
	{ id: 2, callFrame: frame("work") },
	{ id: 3, callFrame: frame("(idle)") },
]
const busyProfile = { nodes, startTime: 1000, samples: [2, 2], timeDeltas: [1000, 1000] }

const WINDOW = "5 seconds"
const POSTED = `POST ${PROFILES_PATH}`

const answer = (status: number) => new Response("{}", { status })

interface Sent {
	readonly headers: Readonly<Record<string, string>>
	readonly body: unknown
	readonly signal: AbortSignal
	readonly response: Response
}

interface LogLine {
	readonly level: string
	readonly message: string
}

/** A fake inspector and collector that record, in one list, the order things happened in. */
const makeHarness = (
	setup: {
		/** One per `Profiler.stop`, then busy profiles. */
		readonly profiles?: ReadonlyArray<unknown>
		/** The collector's answer to the nth request, counted from 1. Default 200. */
		readonly respond?: (attempt: number) => Response
		/** The inspector refuses `Profiler.start`. */
		readonly refuseStart?: boolean
		/** The inspector refuses the nth `Profiler.stop`, counted from 1. */
		readonly refuseStop?: (stop: number) => boolean
		/** The inspector refuses the nth `Profiler.start`, counted from 1. */
		readonly refuseStartAt?: (start: number) => boolean
	} = {},
) => {
	const events: Array<string> = []
	const params: Array<unknown> = []
	let stops = 0
	let starts = 0
	const requests: Array<Sent> = []
	const logs: Array<LogLine> = []
	const profiles = [...(setup.profiles ?? [])]

	class Session implements InspectorSession {
		connect() {
			events.push("connect")
		}
		disconnect() {
			events.push("disconnect")
		}
		post(...[method, sent, callback]: Parameters<InspectorSession["post"]>) {
			events.push(method)
			if (sent !== undefined) params.push(sent)
			if (method === "Profiler.start") {
				starts += 1
				if (setup.refuseStart === true || setup.refuseStartAt?.(starts) === true)
					return callback(new Error("Profiler is already started"), {})
			}
			if (method !== "Profiler.stop") return callback(null, {})
			stops += 1
			if (setup.refuseStop?.(stops) === true) return callback(new Error("Profiler is not started"), {})
			const profile = profiles.shift() ?? busyProfile
			callback(null, {
				// Reading the profile is the first step of decoding it.
				get profile() {
					events.push("profile read")
					return profile
				},
			})
		}
	}

	const client = HttpClient.make((request, url, signal) =>
		Effect.sync(() => {
			const response = setup.respond?.(requests.length + 1) ?? answer(200)
			const body: unknown =
				request.body._tag === "Uint8Array"
					? JSON.parse(new TextDecoder().decode(request.body.body))
					: undefined
			requests.push({ headers: request.headers, body, signal, response })
			events.push(`${request.method} ${url.pathname}`)
			return HttpClientResponse.fromWeb(request, response)
		}),
	)

	const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
		logs.push({ level: logLevel, message: Arr.join(Arr.map(Arr.ensure(message), String), " ") })
	})

	return {
		events,
		/** The params of every inspector command that carried any. */
		params,
		requests,
		logs,
		/** What happened from the first `Profiler.stop` on, repeated reads of one profile as one. */
		sinceFirstStop: () => Arr.dedupeAdjacent(events.slice(events.indexOf("Profiler.stop"))),
		layer: (options: Partial<ProfilerLayerOptions> = {}) =>
			profilerLayer({
				baseUrl: "http://collector.test",
				resource: { serviceName: "checkout" },
				headers: { authorization: "Bearer key" },
				profiling: { window: WINDOW },
				loadBuiltin: (): InspectorModule => ({ Session }),
				...options,
			}).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client))),
		/** Waits for the nth log line: the loop logs an export's outcome, then sleeps again. */
		logged: (count: number) =>
			Effect.promise(() => vi.waitFor(() => expect(logs).toHaveLength(count), { interval: 5 })),
		/** Captures every level, debug included, in place of the default logger. */
		run: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
			effect.pipe(
				Effect.provide(Logger.layer([logger])),
				Effect.provideService(References.MinimumLogLevel, "Debug"),
			),
	}
}

type Harness = ReturnType<typeof makeHarness>

const stopsIn = (harness: Harness) => Arr.filter(harness.events, (event) => event === "Profiler.stop")

const levels = (harness: Harness) => Arr.map(harness.logs, (line) => line.level)

describe("profilerLayer without an inspector", () => {
	it.effect("builds without profiling when the inspector takes a session and never answers", () => {
		const calls: Array<string> = []
		class Silent implements InspectorSession {
			connect() {}
			disconnect() {
				calls.push("disconnect")
			}
			post(method: string) {
				calls.push(method)
			}
		}
		const harness = makeHarness()
		const cleared = vi.spyOn(globalThis, "clearTimeout")
		return Effect.gen(function* () {
			const building = yield* Effect.forkChild(
				Layer.build(harness.layer({ loadBuiltin: () => ({ Session: Silent }) })),
			)
			yield* TestClock.adjust(PROFILER_SETUP_TIMEOUT)
			const exit = yield* Fiber.await(building)
			expect(Exit.isSuccess(exit)).toBe(true)
			expect(levels(harness)).toEqual(["Warn"])
			expect(harness.logs[0]?.message).toContain("the inspector did not answer")
			// Ended at once, with the app still running: nothing it started keeps sampling.
			expect(calls).toEqual(["Profiler.enable", "disconnect"])
			// The interrupted command's own timer is cleared, so it cannot hold the process open.
			expect(cleared).toHaveBeenCalled()
		}).pipe(harness.run, Effect.ensuring(Effect.sync(() => cleared.mockRestore())))
	})
})

describe("profilerLayer", () => {
	it.effect("restarts the profiler before a window is decoded, then sends it in one request", () => {
		const harness = makeHarness()
		return Effect.gen(function* () {
			yield* Layer.build(harness.layer())
			expect(harness.requests).toEqual([])

			yield* TestClock.adjust(WINDOW)

			expect(harness.sinceFirstStop()).toEqual([
				"Profiler.stop",
				"Profiler.start",
				"profile read",
				POSTED,
			])
			expect(harness.requests).toHaveLength(1)
			const sent = harness.requests[0]
			expect(sent?.headers["otlp-profiles-development-version"]).toBe("1")
			expect(sent?.headers["authorization"]).toBe("Bearer key")
			// The export is not app work: it joins no trace.
			expect(sent?.headers["traceparent"]).toBeUndefined()
			expect(sent?.body).toHaveProperty("resourceProfiles")
			expect(harness.logs).toEqual([])
		}).pipe(harness.run)
	})

	it.effect("exports the last partial window when the scope closes", () => {
		const harness = makeHarness()
		return Effect.gen(function* () {
			const scope = yield* Scope.make()
			yield* Layer.buildWithScope(harness.layer(), scope)
			yield* TestClock.adjust("2 seconds")
			expect(harness.requests).toEqual([])

			yield* Scope.close(scope, Exit.void)

			expect(harness.sinceFirstStop()).toEqual(["Profiler.stop", "profile read", POSTED, "disconnect"])
			expect(harness.requests[0]?.response.bodyUsed).toBe(true)
		}).pipe(harness.run)
	})

	it.effect("stops the profiler when it cannot restart, and exports nothing more at shutdown", () => {
		const harness = makeHarness({
			refuseStop: (stop) => stop === 1,
			refuseStartAt: (start) => start === 2,
		})
		return Effect.gen(function* () {
			const scope = yield* Scope.make()
			yield* Layer.buildWithScope(harness.layer(), scope)
			yield* TestClock.adjust(WINDOW)
			yield* harness.logged(2)
			expect(harness.logs[1]?.message).toContain("stopped")
			// The swap's stop, the restart's stop, then the loop stopping the profiler itself.
			expect(stopsIn(harness)).toHaveLength(3)

			yield* Scope.close(scope, Exit.void)
			expect(stopsIn(harness)).toHaveLength(3)
			expect(harness.requests).toEqual([])
			expect(harness.logs).toHaveLength(2)
		}).pipe(harness.run)
	})

	it.effect("says once when a window's span log overflowed, then only at debug", () => {
		const harness = makeHarness()
		const timeline = makeSpanTimeline()
		const overflowing: SpanTimeline = {
			...timeline,
			drain: () => ({ ...timeline.drain(), overflowed: true }),
		}
		return Effect.gen(function* () {
			yield* Layer.build(harness.layer({ timeline: overflowing }))
			yield* TestClock.adjust(WINDOW)
			yield* harness.logged(1)
			yield* TestClock.adjust(WINDOW)
			yield* harness.logged(2)
			expect(levels(harness)).toEqual(["Warn", "Debug"])
			expect(harness.logs[0]?.message).toContain("not linked to spans")
			// Overflow costs span links, never the window.
			expect(harness.requests).toHaveLength(2)
		}).pipe(harness.run)
	})

	it.effect("keeps profiling through failed exports, warning once per outage", () => {
		const statuses = [404, 404, 200, 503]
		const harness = makeHarness({ respond: (attempt) => answer(statuses[attempt - 1] ?? 200) })
		return Effect.gen(function* () {
			yield* Layer.build(harness.layer())
			yield* Effect.forEach(statuses, (_, index) =>
				Effect.andThen(TestClock.adjust(WINDOW), harness.logged(index + 1)),
			)

			expect(harness.requests).toHaveLength(4)
			expect(levels(harness)).toEqual(["Warn", "Debug", "Info", "Warn"])
			expect(harness.logs[0]?.message).toContain("404")
			expect(harness.logs[1]?.message).toContain("404")
			expect(harness.logs[2]?.message).toContain("recovered after 2 failed exports")
			expect(harness.logs[3]?.message).toContain("503")
		}).pipe(harness.run)
	})
})

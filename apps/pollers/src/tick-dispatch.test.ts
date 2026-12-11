import { describe, expect, it } from "@effect/vitest"
import { Effect, String as Str, Option } from "effect"
import * as Arr from "effect/Array"
import {
	authorizePollerTickRequest,
	dispatchPollerTick,
	POLLERS_HOP_SECRET,
	SELF_BINDING,
	TICK_PATH,
} from "./tick-dispatch"

const TOKEN = "pollers-hop-secret"
const ENV = { [POLLERS_HOP_SECRET]: TOKEN, INTERNAL_SERVICE_TOKEN: "shared-internal-token" }

const tickRequest = (init: {
	cron?: string
	lane?: string
	timeoutMs?: string
	authorization?: string
	cfConnectingIp?: string
	method?: string
	path?: string
}) => {
	const url = new URL(`https://maple-pollers.internal${init.path ?? TICK_PATH}`)
	if (init.cron !== undefined) url.searchParams.set("cron", init.cron)
	if (init.lane !== undefined) url.searchParams.set("lane", init.lane)
	if (init.timeoutMs !== undefined) url.searchParams.set("timeoutMs", init.timeoutMs)
	return new Request(url, {
		method: init.method ?? "POST",
		headers: {
			...Option.match(Option.fromUndefinedOr(init.authorization), {
				onNone: () => undefined,
				onSome: (authorization) => ({ authorization }),
			}),
			...Option.match(Option.fromUndefinedOr(init.cfConnectingIp), {
				onNone: () => undefined,
				onSome: (cfConnectingIp) => ({ "cf-connecting-ip": cfConnectingIp }),
			}),
		},
	})
}

const fakeBinding = (status: number, answer: { body?: string; headers?: HeadersInit } = {}) => {
	const seen: Array<Request> = []
	const binding = {
		fetch: (input: RequestInfo, init?: RequestInit) => {
			seen.push(new Request(input, init))
			return Promise.resolve(
				new Response(answer.body ?? null, {
					status,
					...Option.match(Option.fromUndefinedOr(answer.headers), {
						onNone: () => undefined,
						onSome: (headers) => ({ headers }),
					}),
				}),
			)
		},
	}
	return { binding, seen }
}

describe("authorizePollerTickRequest", () => {
	it.effect("accepts a known cron and lane with the per-Worker hop bearer", () =>
		Effect.gen(function* () {
			const tick = yield* authorizePollerTickRequest(
				tickRequest({
					cron: "*/5 * * * *",
					lane: "vercel",
					authorization: `Bearer ${TOKEN}`,
				}),
				ENV,
			)
			expect(tick).toEqual({ cron: "*/5 * * * *", lane: "vercel" })
		}),
	)

	it.effect("refuses internet requests carrying cf-connecting-ip with 404, even with the bearer", () =>
		Effect.gen(function* () {
			const error = yield* authorizePollerTickRequest(
				tickRequest({
					cron: "*/5 * * * *",
					lane: "vercel",
					authorization: `Bearer ${TOKEN}`,
					cfConnectingIp: "203.0.113.7",
				}),
				ENV,
			).pipe(Effect.flip)
			expect(error.status).toBe(404)
		}),
	)

	it.effect("refuses wrong tokens and unknown cron/lane", () =>
		Effect.gen(function* () {
			const statusOf = (request: Request, env: Record<string, unknown> = ENV) =>
				authorizePollerTickRequest(request, env).pipe(
					Effect.flip,
					Effect.map((error) => error.status),
				)
			expect(
				yield* statusOf(
					tickRequest({
						cron: "*/5 * * * *",
						lane: "vercel",
						authorization: "Bearer shared-internal-token",
					}),
				),
			).toBe(401)
			expect(
				yield* statusOf(
					tickRequest({ cron: "2-59/5 * * * *", lane: "vercel", authorization: `Bearer ${TOKEN}` }),
				),
			).toBe(400)
			expect(
				yield* statusOf(
					tickRequest({
						cron: "*/5 * * * *",
						lane: "vercel",
						timeoutMs: "-5",
						authorization: `Bearer ${TOKEN}`,
					}),
				),
			).toBe(400)
		}),
	)

	it.effect("clamps forwarded timeoutMs to the cron's wall-clock ceiling", () =>
		Effect.gen(function* () {
			const clamped = yield* authorizePollerTickRequest(
				tickRequest({
					cron: "*/5 * * * *",
					lane: "gcp_security",
					timeoutMs: "999999",
					authorization: `Bearer ${TOKEN}`,
				}),
				ENV,
			)
			expect(clamped).toEqual({ cron: "*/5 * * * *", lane: "gcp_security", timeoutMs: 270_000 })
		}),
	)
})

describe("dispatchPollerTick", () => {
	it.effect("posts the cron, lane, and remaining timeoutMs to the self binding with the hop secret", () =>
		Effect.gen(function* () {
			const { binding, seen } = fakeBinding(204)
			yield* dispatchPollerTick("*/5 * * * *", "cost_sync", { ...ENV, [SELF_BINDING]: binding }, 45_000)
			expect(seen).toHaveLength(1)
			const tick = yield* authorizePollerTickRequest(Arr.getUnsafe(seen, 0), ENV)
			expect(tick).toEqual({ cron: "*/5 * * * *", lane: "cost_sync", timeoutMs: 45_000 })
		}),
	)

	it.effect("reports ray and bounded body on handler error", () =>
		Effect.gen(function* () {
			const { binding } = fakeBinding(500, {
				body: `  Worker exceeded resource limits ${Str.repeat(100_000)("x")}`,
				headers: { "cf-ray": "9a00bb11cc22dd33-IAD" },
			})
			const error = yield* dispatchPollerTick("*/5 * * * *", "vercel", {
				...ENV,
				[SELF_BINDING]: binding,
			}).pipe(
				Effect.catchTag("@maple/pollers/errors/PollerTickDispatchUnavailable", Effect.die),
				Effect.flip,
			)
			expect(error.ray).toBe("9a00bb11cc22dd33-IAD")
			expect(error.body?.length).toBe(300)
		}),
	)
})

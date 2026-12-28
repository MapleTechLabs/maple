import { Effect, String as Str, Option } from "effect"
import { HttpClientRequest, HttpServerRequest } from "effect/http"
import { describe, expect, it } from "vitest"
import {
	authorizeServerSelfHop,
	authorizeWebSelfHop,
	dispatchSelfHop,
	readBoundedFailureBody,
} from "./self-hop.ts"

const BINDING = "WORKER_SELF"
const SECRET_NAME = "WORKER_HOP_SECRET"
const SECRET = "random-worker-hop-secret"
const PATH = "/internal/hop"
const URL_STR = `https://maple-worker.internal${PATH}`
const ENV = { [SECRET_NAME]: SECRET, INTERNAL_SERVICE_TOKEN: "shared-token" }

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

describe("self-hop", () => {
	it("dispatches with the per-Worker hop secret and manual redirects, and validates the received request", async () => {
		{
			const { binding, seen } = fakeBinding(204)
			const response = await Effect.runPromise(
				dispatchSelfHop({
					env: { ...ENV, [BINDING]: binding },
					bindingName: BINDING,
					secretName: SECRET_NAME,
					request: HttpClientRequest.post(URL_STR),
				}),
			)
			expect(response.status).toBe(204)
			expect(seen).toHaveLength(1)
			const received = seen[0]!
			expect(received.redirect).toBe("manual")
			await Effect.runPromise(
				authorizeWebSelfHop(received, {
					env: ENV,
					secretName: SECRET_NAME,
					expectedMethod: "POST",
					expectedPath: PATH,
				}),
			)
			await Effect.runPromise(
				authorizeServerSelfHop(HttpServerRequest.fromWeb(received), {
					env: ENV,
					secretName: SECRET_NAME,
					expectedMethod: "POST",
					expectedPath: PATH,
				}),
			)
		}
		{
			// returns SelfHopUnavailable when binding or secret is missing, or the callee refuses
			const reasonOf = (
				env: Record<string, unknown>,
				refusedStatuses?: ReadonlyArray<400 | 401 | 404>,
			) =>
				Effect.runPromise(
					dispatchSelfHop({
						env,
						bindingName: BINDING,
						secretName: SECRET_NAME,
						request: HttpClientRequest.post(URL_STR),
						...Option.match(Option.fromUndefinedOr(refusedStatuses), {
							onNone: () => undefined,
							onSome: (refusedStatuses) => ({ refusedStatuses }),
						}),
					}).pipe(
						Effect.catchTag("@maple/infra/SelfHopTransportError", Effect.die),
						Effect.flip,
						Effect.map((error) => error.reason),
					),
				)
			expect(await reasonOf(ENV)).toBe("no-binding")
			const { binding, seen } = fakeBinding(204)
			expect(await reasonOf({ [BINDING]: binding })).toBe("no-token")
			expect(seen).toHaveLength(0)
			expect(await reasonOf({ ...ENV, [BINDING]: fakeBinding(400).binding })).toBe("refused-400")
			expect(await reasonOf({ ...ENV, [BINDING]: fakeBinding(401).binding })).toBe("refused-401")
			expect(await reasonOf({ ...ENV, [BINDING]: fakeBinding(404).binding })).toBe("refused-404")
			const neverStarted = {
				fetch: () => Promise.reject(new Error("Script startup exceeded CPU time limit.")),
			}
			expect(await reasonOf({ ...ENV, [BINDING]: neverStarted })).toBe("not-started")
		}
		{
			// surfaces the innermost thrown fetch message on transport errors
			const binding = {
				fetch: () => Promise.reject(new Error("Worker exceeded CPU time limit.")),
			}
			const error = await Effect.runPromise(
				dispatchSelfHop({
					env: { ...ENV, [BINDING]: binding },
					bindingName: BINDING,
					secretName: SECRET_NAME,
					request: HttpClientRequest.post(URL_STR),
				}).pipe(Effect.catchTag("@maple/infra/SelfHopUnavailable", Effect.die), Effect.flip),
			)
			expect(error._tag).toBe("@maple/infra/SelfHopTransportError")
			expect(error.failure).toBe("Worker exceeded CPU time limit.")
		}
		{
			// reads bounded failure bodies up to the cap
			const { binding } = fakeBinding(500, {
				body: `  Worker exceeded resource limits ${Str.repeat(100_000)("x")}`,
			})
			const response = await Effect.runPromise(
				dispatchSelfHop({
					env: { ...ENV, [BINDING]: binding },
					bindingName: BINDING,
					secretName: SECRET_NAME,
					request: HttpClientRequest.post(URL_STR),
				}),
			)
			const body = await Effect.runPromise(readBoundedFailureBody(response))
			expect(Str.startsWith("Worker exceeded resource limits")(body)).toBe(true)
			expect(body.length).toBe(300)
		}
		{
			// rejects internet requests carrying cf-connecting-ip with 404 before checking bearer
			const internetRequest = new Request(URL_STR, {
				method: "POST",
				headers: {
					authorization: `Bearer ${SECRET}`,
					"cf-connecting-ip": "203.0.113.7",
				},
			})
			const webError = await Effect.runPromise(
				authorizeWebSelfHop(internetRequest, {
					env: ENV,
					secretName: SECRET_NAME,
					expectedMethod: "POST",
					expectedPath: PATH,
				}).pipe(Effect.flip),
			)
			expect(webError.status).toBe(404)

			const serverError = await Effect.runPromise(
				authorizeServerSelfHop(HttpServerRequest.fromWeb(internetRequest), {
					env: ENV,
					secretName: SECRET_NAME,
				}).pipe(Effect.flip),
			)
			expect(serverError.status).toBe(404)
		}
	})

	it("rejects shared internal tokens, wrong tokens, missing secret config, and wrong method/path", async () => {
		const statusOf = (request: Request, env: Record<string, unknown> = ENV) =>
			Effect.runPromise(
				authorizeWebSelfHop(request, {
					env,
					secretName: SECRET_NAME,
					expectedMethod: "POST",
					expectedPath: PATH,
				}).pipe(
					Effect.flip,
					Effect.map((error) => error.status),
				),
			)
		expect(
			await statusOf(
				new Request(URL_STR, { method: "POST", headers: { authorization: "Bearer shared-token" } }),
			),
		).toBe(401)
		expect(await statusOf(new Request(URL_STR, { method: "POST" }))).toBe(401)
		expect(
			await statusOf(
				new Request(URL_STR, { method: "POST", headers: { authorization: `Bearer ${SECRET}` } }),
				{},
			),
		).toBe(401)
		expect(
			await statusOf(
				new Request(URL_STR, { method: "GET", headers: { authorization: `Bearer ${SECRET}` } }),
			),
		).toBe(404)
		expect(
			await statusOf(
				new Request("https://maple-worker.internal/other", {
					method: "POST",
					headers: { authorization: `Bearer ${SECRET}` },
				}),
			),
		).toBe(404)
		const wrongServerPath = await Effect.runPromise(
			authorizeServerSelfHop(
				HttpServerRequest.fromWeb(
					new Request("https://maple-worker.internal/other", {
						method: "POST",
						headers: { authorization: `Bearer ${SECRET}` },
					}),
				),
				{
					env: ENV,
					secretName: SECRET_NAME,
					expectedMethod: "POST",
					expectedPath: PATH,
				},
			).pipe(Effect.flip),
		)
		expect(wrongServerPath.status).toBe(404)
	})
})

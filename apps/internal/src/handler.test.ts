import { Array as Arr, Effect, Layer, Number as Num, Option, Ref } from "effect"
import type { HttpClient, HttpServerResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { describe, expect, it } from "vitest"
import { makeJwksCache } from "./access/index.ts"
import {
	AUD,
	certsServer,
	generate,
	goodClaims,
	NOW_MS,
	publicJwk,
	sign,
	TEAM,
} from "./access/testing/access-test-support.ts"
import { handleRequest, type RequestLike } from "./handler.ts"
import { ACCESS_AUD_ENV, ACCESS_TEAM_DOMAIN_ENV, INTERNAL_D1_BINDING } from "./resources/env.ts"
import { SqliteD1 } from "./store/testing/sqlite-d1-test-support.ts"

const ROUTES: ReadonlyArray<readonly [string, string]> = [
	["GET", "/"],
	["GET", "/feature/traces"],
	["POST", "/admin/collect"],
	["GET", "/nope"],
]

const requestOf = (method: string, path: string, headers: Record<string, string> = {}): RequestLike => {
	const all = new Headers(headers)
	return { method, url: `https://internal.maple.dev${path}`, headers: { get: (name) => all.get(name) } }
}

const bodyText = (response: HttpServerResponse.HttpServerResponse): string =>
	response.body._tag === "Uint8Array" ? new TextDecoder().decode(response.body.body) : ""

const accessEnv = { [ACCESS_TEAM_DOMAIN_ENV]: TEAM, [ACCESS_AUD_ENV]: AUD }

describe("handleRequest", async () => {
	const key = await generate()
	const jwk = await publicJwk(key, "kid-a")
	const token = await sign(key, goodClaims(), { alg: "RS256", kid: "kid-a" })
	const certs = certsServer(() => [jwk])

	/** Runs requests against one handler, counting admin collections started. */
	const serve = (
		env: Record<string, unknown>,
		requests: ReadonlyArray<RequestLike>,
		layer: Layer.Layer<HttpClient.HttpClient> = certs.layer,
	) =>
		Effect.runPromise(
			Effect.gen(function* () {
				yield* TestClock.setTime(NOW_MS)
				const started = yield* Ref.make(0)
				const handle = handleRequest({
					jwks: yield* makeJwksCache,
					startCollect: Ref.update(started, Num.increment),
				})
				const responses = yield* Effect.forEach(requests, (request) => handle(request, env))
				return { responses, started: yield* Ref.get(started) }
			}).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
		)

	it("refuses every route with 403 when the Access settings are missing", async () => {
		const requests = Arr.map(ROUTES, ([method, path]) =>
			requestOf(method, path, { "cf-access-jwt-assertion": token, "sec-fetch-site": "same-origin" }),
		)
		const fetchesBefore = certs.state.fetches
		const { responses, started } = await serve({ [INTERNAL_D1_BINDING]: new SqliteD1() }, requests)
		expect(Arr.map(responses, (r) => r.status)).toEqual([403, 403, 403, 403])
		expect(started).toBe(0)
		// Half the settings is still none: the team domain alone does not open the door.
		const half = await serve(
			{ [ACCESS_TEAM_DOMAIN_ENV]: TEAM, [INTERNAL_D1_BINDING]: new SqliteD1() },
			requests,
		)
		expect(Arr.map(half.responses, (r) => r.status)).toEqual([403, 403, 403, 403])
		expect(certs.state.fetches).toBe(fetchesBefore)
	})

	it("answers a refused JWT with a bare 403 that names no check", async () => {
		const env = { ...accessEnv, [INTERNAL_D1_BINDING]: new SqliteD1() }
		const wrongAud = await sign(key, goodClaims({ aud: ["other"] }), { alg: "RS256", kid: "kid-a" })
		const { responses } = await serve(env, [
			requestOf("GET", "/"),
			requestOf("GET", "/", { "cf-access-jwt-assertion": "garbage" }),
			requestOf("GET", "/", { "cf-access-jwt-assertion": wrongAud }),
		])
		Arr.forEach(responses, (response) => {
			expect(response.status).toBe(403)
			expect(bodyText(response)).toBe("Forbidden")
		})
	})

	it("serves a 500 error page when the D1 binding is missing", async () => {
		const { responses } = await serve(accessEnv, [
			requestOf("GET", "/", { "cf-access-jwt-assertion": token }),
		])
		const response = Option.getOrThrow(Arr.head(responses))
		expect(response.status).toBe(500)
		expect(bodyText(response)).toContain("The usage database is not bound.")
	})

	it("serves the inventory with a valid token", async () => {
		const { responses } = await serve({ ...accessEnv, [INTERNAL_D1_BINDING]: new SqliteD1() }, [
			requestOf("GET", "/", { "cf-access-jwt-assertion": token }),
		])
		expect(Arr.map(responses, (r) => r.status)).toEqual([200])
	})

	it("starts an admin collect with 202 only for a same-origin POST", async () => {
		const env = { ...accessEnv, [INTERNAL_D1_BINDING]: new SqliteD1() }
		const post = (site: Record<string, string>) =>
			requestOf("POST", "/admin/collect", { "cf-access-jwt-assertion": token, ...site })
		const { responses, started } = await serve(env, [
			post({ "sec-fetch-site": "same-origin" }),
			post({}),
			post({ "sec-fetch-site": "cross-site" }),
			post({ "sec-fetch-site": "same-site" }),
		])
		expect(Arr.map(responses, (r) => r.status)).toEqual([202, 404, 404, 404])
		expect(started).toBe(1)
	})
})

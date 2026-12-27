import { makeLoginSelfHosted } from "@maple/auth"
import { describe, expect, it } from "vitest"
import { Array as Arr, Context, Effect, Layer, Option, Redacted, Scope, String as Str } from "effect"
import * as Cloudflare from "@alchemy.run/cloudflare"
import type { HttpEffect } from "alchemy/Http"
import { type AppGraph, buildApp, graphForPath } from "../worker/http"
import { offlinePorts, offlinePortsWith } from "../../test/offline-http-ports"

interface Call {
	readonly method: "GET" | "POST"
	readonly path: string
	readonly body?: unknown
}

const request = (handler: HttpEffect, call: Call, authorization?: string) =>
	Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const responseEffect: Effect.Effect<Response, never, Scope.Scope> =
					Cloudflare.Workers.makeRequestHandler(handler)({
						kind: "Cloudflare.Workers.WorkerEvent",
						type: "fetch",
						input: new Request(`http://api.test${call.path}`, {
							method: call.method,
							headers: {
								"content-type": "application/json",
								...Option.match(Option.fromUndefinedOr(authorization), {
									onNone: () => undefined,
									onSome: (authorization) => ({ authorization }),
								}),
							},
							...Option.match(Option.fromUndefinedOr(call.body), {
								onNone: () => undefined,
								onSome: (body) => ({ body: JSON.stringify(body) }),
							}),
						}),
					})
				const response = yield* responseEffect
				return {
					status: response.status,
					cors: response.headers.get("access-control-allow-origin"),
					body: yield* Effect.promise(() => response.text()),
				}
			}),
		).pipe(Effect.provide(offlinePorts)),
	)

const login = () =>
	Effect.runPromise(
		makeLoginSelfHosted({
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_ROOT_PASSWORD: Option.some(Redacted.make("offline-benchmark-only")),
		})("offline-benchmark-only"),
	)

/** Both graphs over one memo map: the first to build a group decides what its handlers see in both. */
const buildInOrder = async (order: readonly [AppGraph, AppGraph]) => {
	const memo = Layer.makeMemoMapUnsafe()
	const first = await Effect.runPromise(buildApp(Context.empty(), offlinePorts, order[0], memo))
	const second = await Effect.runPromise(buildApp(Context.empty(), offlinePorts, order[1], memo))
	return [first, second] as const
}

const ORDERS = [
	["boot", "full"],
	["full", "boot"],
] as const

const SESSION: Call = { method: "GET", path: "/api/auth/session" }

const BILLING: ReadonlyArray<Call> = [
	{ method: "GET", path: "/internal/billing/customer" },
	{ method: "GET", path: "/internal/billing/ai-credit-usage" },
	{ method: "GET", path: "/internal/billing/daily-spend" },
	{ method: "GET", path: "/internal/billing/invoices" },
	{ method: "GET", path: "/internal/billing/usage?featureId=logs" },
	{ method: "GET", path: "/internal/billing/account" },
	{ method: "GET", path: "/internal/billing/account/usage" },
	{ method: "GET", path: "/internal/billing/profile" },
	{ method: "POST", path: "/internal/billing/attach", body: { planId: "startup" } },
	{ method: "POST", path: "/internal/billing/preview-attach", body: { planId: "startup" } },
	{ method: "POST", path: "/internal/billing/portal", body: {} },
	{ method: "POST", path: "/internal/billing/account/link", body: { orgId: "org_other" } },
]

describe("dashboard boot graph", () => {
	it("routes only the session read and billing to it", () => {
		expect(
			Arr.map(
				[
					"/api/auth/session",
					"//API/auth/session",
					"/internal/billing/customer",
					"/api/auth/session/refresh",
					"/api/auth/login",
					"/internal/billing-other",
					"/api/billing/plans",
					"/internal/query-engine/execute-batch",
					"/v2/traces",
				],
				graphForPath,
			),
		).toEqual(["boot", "boot", "boot", "full", "full", "full", "full", "query", "full"])
	})

	it("answers exactly like the full graph in either build order", async () => {
		const session = `Bearer ${(await login()).token}`
		for (const order of ORDERS) {
			const [first, second] = await buildInOrder(order)
			for (const call of [
				SESSION,
				...BILLING,
				{ method: "GET", path: "/internal/billing/nope" },
			] satisfies Array<Call>) {
				for (const authorization of [undefined, "Bearer maple_ak_rejected", session]) {
					const answer = await request(first, call, authorization)
					const label = `${Arr.join(order, "→")} ${call.path}: ${answer.body}`
					expect(await request(second, call, authorization), label).toEqual(answer)
					expect(answer.body, label).not.toContain("UnexpectedError")
				}
			}
			expect((await request(first, SESSION, session)).status).toBe(200)
			expect((await request(first, SESSION)).status).toBe(401)
			expect(
				(
					await request(
						first,
						{ method: "GET", path: "/internal/billing/customer" },
						"Bearer maple_ak_rejected",
					)
				).status,
			).toBe(403)
		}
	})

	// The API-level error middleware sits on the groups the boot graph selects, so it must survive.
	it("keeps the validation envelope of a request that does not decode", async () => {
		const session = `Bearer ${(await login()).token}`
		const boot = await Effect.runPromise(buildApp(Context.empty(), offlinePorts, "boot"))
		const answer = await request(boot, { method: "GET", path: "/internal/billing/usage" }, session)
		expect(answer.status).toBe(400)
		expect(answer.body).toContain("V1RequestValidationError")
	})

	// Every org's Admin role holds the permission; only Maple's own org has the page behind it.
	it("reports the feedback triage permission to Maple's own organization only", async () => {
		const session = `Bearer ${(await login()).token}`
		for (const [internalOrg, isListed] of [
			["default", true],
			["org_maple_internal", false],
		] as const) {
			const ports = offlinePortsWith({ MAPLE_INTERNAL_ORG_ID: internalOrg })
			const boot = await Effect.runPromise(buildApp(Context.empty(), ports, "boot"))
			const answer = await request(boot, SESSION, session)
			expect(Str.includes("agent_feedback:triage")(answer.body), internalOrg).toBe(isListed)
			expect(answer.body).toContain("organization:manage")
		}
	})
})

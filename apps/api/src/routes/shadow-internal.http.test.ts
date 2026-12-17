import { describe, expect, it } from "vitest"
import { Effect, Option, Redacted, DateTime } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { shadowDirectory, shadowEligible } from "@maple/backend/services/org/shadow-directory"
import { compileShadow } from "@maple/backend/services/warehouse/shadow-queries"
import { makeRecordingTracer } from "@maple/backend/testing/recording-tracer"
import { shadowHandler } from "./shadow-internal.http"

const token = "independent-worker-token"
const end = Math.floor(DateTime.toEpochMillis(DateTime.nowUnsafe()) / 60000) * 60 - 180
const request = { kind: "traces", org: "org_a", start: end - 600, end }
const harness = (
	serviceToken: string | undefined = token,
	warehouseUnavailable = false,
	configured = true,
) => {
	const seen: string[] = []
	let enabled = true
	const handler = shadowHandler(
		serviceToken,
		configured
			? {
					page: () => Effect.succeed({ orgs: ["org_a"], next: null }),
					allowed: (id) => Effect.succeed(enabled && id === "org_a"),
				}
			: undefined,
		(input) =>
			Effect.gen(function* () {
				seen.push(input.tenant.orgId)
				if (warehouseUnavailable) return yield* Effect.fail("private query details")
				expect(input.tenant.userId).toBe("system-smart-alerts")
				const compiled = yield* compileShadow(input)[input.kind]
				expect(compiled.tenantScope).toBe("single-tenant")
				expect(compiled.sql).toContain("traces.OrgId = 'org_a'")
				return { rows: [{ series: [] }], rowCount: 1 }
			}),
	)
	return {
		seen,
		disable: () => {
			enabled = false
		},
		send: async (body: unknown, bearer = token) => {
			const req = HttpServerRequest.fromWeb(
				new Request("https://api.localhost/api/internal/smart-alerts", {
					method: "POST",
					headers: { authorization: "Bearer " + bearer },
					body: JSON.stringify(body),
				}),
			)
			return HttpServerResponse.toWeb(await Effect.runPromise(handler(req)))
		},
	}
}
describe("internal shadow aggregates", () => {
	it("only builds a directory in managed US production with Clerk credentials", async () => {
		const env = {
			MAPLE_REGION: "us",
			MAPLE_ENVIRONMENT: "production",
			MAPLE_AUTH_MODE: "clerk",
			CLERK_SECRET_KEY: Option.some(Redacted.make("sk_test_shadow")),
		} as const
		expect(shadowDirectory(env)).toBeDefined()
		expect(shadowDirectory({ ...env, MAPLE_REGION: "eu" })).toBeUndefined()
		expect(shadowDirectory({ ...env, MAPLE_ENVIRONMENT: "pr-1" })).toBeUndefined()
		expect(shadowDirectory({ ...env, MAPLE_AUTH_MODE: "self_hosted" })).toBeUndefined()
		expect(shadowDirectory({ ...env, CLERK_SECRET_KEY: Option.none() })).toBeUndefined()
		const h = harness(token, false, false)
		expect((await h.send(request)).status).toBe(401)
		expect((await h.send({ kind: "discover", offset: 0 })).status).toBe(401)
		expect(h.seen).toEqual([])
	})
	it("returns a generic 503 when the warehouse fails", async () => {
		const response = await harness(token, true).send(request)
		expect(response.status).toBe(503)
		expect(await response.text()).toBe("")
	})
	it("refuses requests without a configured worker token", async () => {
		const h = harness("")
		expect((await h.send(request)).status).toBe(401)
		expect(h.seen).toEqual([])
	})
	it("requires US opt-in and a distinct service token", async () => {
		expect(shadowEligible({ smartalertsshadow: true, regions: ["us"] })).toBe(true)
		expect(shadowEligible({ smartalertsshadow: true, regions: ["eu"] })).toBe(false)
		expect(shadowEligible({ smartalertsshadow: "true" })).toBe(false)
		expect(shadowEligible({})).toBe(false)
		const h = harness()
		for (const bearer of ["", "scraper", "customer-key"]) {
			expect((await h.send(request, bearer)).status).toBe(401)
		}
		expect(h.seen).toEqual([])
	})
	it("rechecks every read, including after a successful discovery", async () => {
		const h = harness()
		const page = await h.send({ kind: "discover", offset: 0 })
		expect(await page.json()).toEqual({ orgs: ["org_a"], next: null })
		expect((await h.send({ ...request, org: "org_b" })).status).toBe(403)
		for (const kind of ["traces", "context"]) {
			const response = await h.send({ ...request, kind })
			expect(response.status).toBe(200)
			expect(await response.json()).toEqual({ rows: [{ series: [] }] })
		}
		h.disable()
		expect((await h.send(request)).status).toBe(403)
		expect(h.seen).toEqual(["org_a", "org_a"])
	})
	it("opens no span for a read or anything below it", async () => {
		const { spans, tracer } = makeRecordingTracer()
		const handler = shadowHandler(
			token,
			{
				page: () =>
					Effect.succeed({ orgs: ["org_a"], next: null }).pipe(Effect.withSpan("Clerk.list")),
				allowed: () => Effect.succeed(true).pipe(Effect.withSpan("Clerk.get")),
			},
			() => Effect.succeed({ rows: [] }).pipe(Effect.withSpan("SmartAlerts.read")),
		)
		const send = (body: unknown) =>
			handler(
				HttpServerRequest.fromWeb(
					new Request("https://api.localhost/api/internal/smart-alerts", {
						method: "POST",
						headers: { authorization: "Bearer " + token },
						body: JSON.stringify(body),
					}),
				),
			).pipe(Effect.withTracer(tracer), Effect.runPromise)
		expect((await send(request)).status).toBe(200)
		expect((await send({ kind: "discover", offset: 0 })).status).toBe(200)
		expect(spans).toEqual([])
		// The same effects do open spans outside the handler, so the tracer above was live.
		await Effect.succeed(1).pipe(Effect.withSpan("control"), Effect.withTracer(tracer), Effect.runPromise)
		expect(spans).toHaveLength(1)
	})
	it("rejects caller SQL, arbitrary filters, invalid or unsettled windows", async () => {
		const h = harness()
		for (const override of [
			{ kind: "query" },
			{ sql: "SELECT 1" },
			{ environment: "dev" },
			{ end: end + 180 },
			{ start: end - 660 },
			{ start: end - 1 },
			{ start: end },
		]) {
			expect((await h.send({ ...request, ...override })).status).toBe(400)
		}
		expect(h.seen).toEqual([])
	})
})

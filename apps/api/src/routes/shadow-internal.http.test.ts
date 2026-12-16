import { describe, expect, it } from "vitest"
import { Effect, Option, Redacted, DateTime, Record as Rec } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { prepareRawSql } from "@maple/query-engine/runtime"
import { shadowDirectory, shadowEligible } from "@maple/backend/services/org/shadow-directory"
import { shadowQueries } from "@maple/backend/services/warehouse/shadow-queries"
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
				yield* prepareRawSql({
					sql: input.sql,
					startTime: input.startTime,
					endTime: input.endTime,
					orgId: input.tenant.orgId,
					granularitySeconds: 60,
					workload: "interactive",
				})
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
	it("scans the same full hour for long-running requests and their HTTP and database context", () => {
		for (const query of Rec.values(shadowQueries)) {
			expect(query).toContain("Timestamp >= $__startTime - INTERVAL 3600 SECOND")
			expect(query).toContain("Duration <= 3600000000000")
			expect(query).toContain("toInt64(toUnixTimestamp($__startTime)) * 1000000000")
		}
	})
	it("scopes the carry-in index and keeps current spans independent of older buckets", () => {
		for (const query of Rec.values(shadowQueries)) {
			expect(query).toContain(
				"Timestamp >= $__startTime OR (ServiceName, toStartOfFiveMinutes(Timestamp)) IN (",
			)
			expect(query).toContain("SELECT DISTINCT ServiceName, toStartOfFiveMinutes(Timestamp)")
			expect(query).toContain("AND Timestamp < $__startTime")
			expect(query.split("$__orgFilter")).toHaveLength(3)
			expect(query.split("Duration <= 3600000000000")).toHaveLength(3)
		}
	})
	it("returns a generic 503 when the warehouse fails", async () => {
		const response = await harness(token, true).send(request)
		expect(response.status).toBe(503)
		expect(await response.text()).toBe("")
	})
	it("owns a span by its own finish minute even if the parent ages out on the next read", () => {
		expect(shadowQueries.traces).toContain("intDiv(c.finished, 60000000000)*60 AS ts")
		expect(shadowQueries.traces).not.toContain("p.finished")
		expect(shadowQueries.traces).toContain(
			"ts >= toUnixTimestamp($__startTime) AND ts < toUnixTimestamp($__endTime)",
		)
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
		for (const q of Rec.values(shadowQueries)) expect(q).toContain("$__orgFilter")
	})
})

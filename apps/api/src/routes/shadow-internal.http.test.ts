import { describe, expect, it } from "vitest"
import { Deferred, Effect, Fiber, Option, Redacted, DateTime } from "effect"
import { TestClock } from "effect/testing"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { shadowDirectory, shadowEligible } from "@maple/backend/services/org/shadow-directory"
import { compileShadow } from "@maple/backend/services/warehouse/shadow-queries"
import { makeRecordingTracer } from "@maple/backend/testing/recording-tracer"
import type { SmartAlertsShadowReport } from "@maple/backend/services/alerts/SmartAlertsShadowService"
import { SHADOW_NOTIFY_TIMEOUT, shadowHandler } from "./shadow-internal.http"

const token = "independent-worker-token"
const end = Math.floor(DateTime.toEpochMillis(DateTime.nowUnsafe()) / 60000) * 60 - 180
const request = { kind: "traces", org: "org_a", start: end - 600, end }
const report = {
	kind: "report",
	org: "org_a",
	through: end,
	warmup: 120,
	version: "25.0.0-shadow.1",
	events: [
		[end - 60, "warn", "maple-api", "database_latency"],
		[end - 120, "held", "maple-api", ""],
	],
}
const harness = (
	serviceToken: string | undefined = token,
	warehouseUnavailable = false,
	configured = true,
	storageUnavailable = false,
	sendingUnavailable: boolean | "defect" = false,
) => {
	const notified: string[] = []
	const seen: string[] = []
	const reports: Array<{ readonly orgId: string; readonly report: SmartAlertsShadowReport }> = []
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
		(orgId, sent) =>
			Effect.gen(function* () {
				if (storageUnavailable) return yield* Effect.fail("private storage details")
				reports.push({ orgId, report: sent })
				return { stored: sent.events.length }
			}),
		(orgId) =>
			Effect.gen(function* () {
				notified.push(orgId)
				if (sendingUnavailable === "defect") return yield* Effect.die("private delivery details")
				if (sendingUnavailable) return yield* Effect.fail("private delivery details")
				return { sent: 1, failed: 0, expired: 0 }
			}),
	)
	return {
		seen,
		notified,
		reports,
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
	it("answers a stored report when its sends never finish, inside the worker's wait", async () => {
		const response = await Effect.gen(function* () {
			yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.nowUnsafe()))
			const started = yield* Deferred.make<void>()
			const handler = shadowHandler(
				token,
				{
					page: () => Effect.succeed({ orgs: ["org_a"], next: null }),
					allowed: () => Effect.succeed(true),
				},
				() => Effect.succeed({ rows: [] }),
				() => Effect.succeed({ stored: 2 }),
				() => Effect.andThen(Deferred.succeed(started, undefined), Effect.never),
			)
			const pending = yield* Effect.forkChild(
				handler(
					HttpServerRequest.fromWeb(
						new Request("https://api.localhost/api/internal/smart-alerts", {
							method: "POST",
							headers: { authorization: "Bearer " + token },
							body: JSON.stringify(report),
						}),
					),
				),
			)
			yield* Deferred.await(started)
			yield* TestClock.adjust(SHADOW_NOTIFY_TIMEOUT)
			return HttpServerResponse.toWeb(yield* Fiber.join(pending))
		}).pipe(Effect.provide(TestClock.layer()), Effect.runPromise)
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ stored: 2 })
	})
	it("opens no span for a read, a report or anything below them", async () => {
		const { spans, tracer } = makeRecordingTracer()
		const handler = shadowHandler(
			token,
			{
				page: () =>
					Effect.succeed({ orgs: ["org_a"], next: null }).pipe(Effect.withSpan("Clerk.list")),
				allowed: () => Effect.succeed(true).pipe(Effect.withSpan("Clerk.get")),
			},
			() => Effect.succeed({ rows: [] }).pipe(Effect.withSpan("SmartAlerts.read")),
			() =>
				Effect.succeed({ stored: 2 }).pipe(Effect.withSpan("SmartAlertsShadowService.recordReport")),
			() =>
				Effect.succeed({ sent: 1, failed: 0, expired: 0 }).pipe(
					Effect.withSpan("SmartAlertsNotifier.notifyPending"),
				),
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
		expect((await send(report)).status).toBe(200)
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
	it("stores a report for an opted-in org and answers how many decisions it took", async () => {
		const h = harness()
		const response = await h.send(report)
		expect(response.status).toBe(200)
		expect(response.headers.get("cache-control")).toBe("private, no-store")
		expect(await response.json()).toEqual({ stored: 2 })
		expect(h.reports).toEqual([
			{
				orgId: "org_a",
				report: {
					through: end,
					warmupMinutes: 120,
					version: "25.0.0-shadow.1",
					events: [
						{
							minute: end - 60,
							decision: "warn",
							service: "maple-api",
							reason: "database_latency",
							evidence: null,
						},
						{
							minute: end - 120,
							decision: "held",
							service: "maple-api",
							reason: "",
							evidence: null,
						},
					],
				},
			},
		])
		// A tick that decided nothing still reports where the worker got to.
		expect(await (await h.send({ ...report, warmup: 0, events: [] })).json()).toEqual({ stored: 0 })
		expect(h.reports).toHaveLength(2)
	})

	it("refuses a report without the worker token, for another org, and after opt-out", async () => {
		const h = harness()
		for (const bearer of ["", "scraper", "customer-key"]) {
			expect((await h.send(report, bearer)).status).toBe(401)
		}
		expect((await h.send({ ...report, org: "org_b" })).status).toBe(403)
		expect((await harness(token, false, false).send(report)).status).toBe(401)
		h.disable()
		expect((await h.send(report)).status).toBe(403)
		expect(h.reports).toEqual([])
	})
	it("sends what is unsent after each stored report, and a failed send still stores the report", async () => {
		const h = harness()
		expect((await h.send(report)).status).toBe(200)
		expect((await h.send({ ...report, events: [] })).status).toBe(200)
		// A report with nothing new is the retry for one whose send failed.
		expect(h.notified).toEqual(["org_a", "org_a"])
		const failing = harness(token, false, true, false, true)
		const response = await failing.send(report)
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ stored: 2 })
		expect(failing.reports).toHaveLength(1)
		// A bug in sending is no different: the report is stored and the worker is not told to retry.
		const broken = await harness(token, false, true, false, "defect").send(report)
		expect(broken.status).toBe(200)
		expect(await broken.json()).toEqual({ stored: 2 })
		// Nothing is stored for a refused report, so nothing is sent for it either.
		const refused = harness()
		expect((await refused.send({ ...report, org: "org_b" })).status).toBe(403)
		const unstored = harness(token, false, true, true)
		expect((await unstored.send(report)).status).toBe(503)
		expect([...refused.notified, ...unstored.notified]).toEqual([])
	})
})

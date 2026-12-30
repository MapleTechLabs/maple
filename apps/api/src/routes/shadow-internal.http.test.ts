import { describe, expect, it } from "vitest"
import {
	Array as Arr,
	Deferred,
	Effect,
	Fiber,
	Logger,
	Option,
	Redacted,
	References,
	DateTime,
	String as Str,
} from "effect"
import { TestClock } from "effect/testing"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import type { OrgId } from "@maple/domain/http"
import { shadowDirectory, shadowEligible } from "@maple/backend-core/org/shadow-directory"
import { WarehouseQuotaExceededError, WarehouseUpstreamError } from "@maple/domain/http"
import { WarehouseResponseLimitError } from "@maple/query-engine/execution"
import { compileShadow } from "@maple/backend-core/warehouse/shadow-queries"
import { makeRecordingTracer } from "@maple/backend-testing/recording-tracer"
import type { SmartAlertsShadowReport } from "@maple/backend-alerting/SmartAlertsShadowService"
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
	settingsUnavailable = false,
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
				const compiled = yield* compileShadow(input, "column")[input.kind]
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
		(orgIds) => (settingsUnavailable ? Effect.fail("private storage details") : Effect.succeed(orgIds)),
	)
	const sendRaw = async (body: string, bearer = token) => {
		const req = HttpServerRequest.fromWeb(
			new Request("https://api.localhost/api/internal/smart-alerts", {
				method: "POST",
				headers: { authorization: "Bearer " + bearer },
				body,
			}),
		)
		return HttpServerResponse.toWeb(await Effect.runPromise(handler(req)))
	}
	return {
		seen,
		notified,
		reports,
		disable: () => {
			enabled = false
		},
		sendRaw,
		send: (body: unknown, bearer = token) => sendRaw(JSON.stringify(body), bearer),
	}
}
describe("internal shadow aggregates", () => {
	it.each([
		{
			failure: new WarehouseResponseLimitError({ kind: "bytes", message: "private query details" }),
			logged: { error: "@maple/query-engine/execution/WarehouseResponseLimitError", limit: "bytes" },
		},
		{
			failure: new WarehouseQuotaExceededError({
				message: "private query details",
				pipeName: "smart_alerts.shadow",
				setting: "max_memory_usage",
			}),
			logged: {
				error: "@maple/http/errors/WarehouseQuotaExceededError",
				limit: "max_memory_usage",
			},
		},
		{
			failure: new WarehouseUpstreamError({
				message: "private query details",
				pipeName: "smart_alerts.shadow",
			}),
			logged: { error: "@maple/http/errors/WarehouseUpstreamError" },
		},
		{ failure: "private query details", logged: { error: "unknown" } },
	])("logs whose read failed and why, without its message: $logged.error", async ({ failure, logged }) => {
		const logs: Array<{
			readonly message: string
			readonly annotations: Readonly<Record<string, unknown>>
		}> = []
		const capture = Logger.layer([
			Logger.make(({ fiber, message }) => {
				logs.push({
					message: String(message),
					annotations: fiber.getRef(References.CurrentLogAnnotations),
				})
			}),
		])
		const handler = shadowHandler(
			token,
			{
				page: () => Effect.succeed({ orgs: ["org_a"], next: null }),
				allowed: () => Effect.succeed(true),
			},
			() => Effect.fail(failure),
			() => Effect.succeed({ stored: 0 }),
			() => Effect.succeed({ sent: 0, failed: 0, expired: 0 }),
			() => Effect.succeed([]),
		)
		const response = await handler(
			HttpServerRequest.fromWeb(
				new Request("https://api.localhost/api/internal/smart-alerts", {
					method: "POST",
					headers: { authorization: "Bearer " + token },
					body: JSON.stringify(request),
				}),
			),
		).pipe(Effect.provide(capture), Effect.runPromise)
		expect(response.status).toBe(503)
		expect(logs).toEqual([
			{
				message: "Smart Alerts shadow read failed",
				annotations: {
					kind: "traces",
					orgId: "org_a",
					start: request.start,
					end: request.end,
					...logged,
				},
			},
			{ message: "Smart Alerts shadow request failed", annotations: { stage: "traces" } },
		])
		expect(JSON.stringify(logs)).not.toContain("private")
	})
	it("only builds a directory in managed US production with Clerk credentials", async () => {
		{
			const env = {
				MAPLE_REGION: "us",
				MAPLE_ENVIRONMENT: "production",
				MAPLE_AUTH_MODE: "clerk",
				CLERK_SECRET_KEY: Option.some(Redacted.make("sk_test_shadow")),
			} as const
			const paid = { list: Effect.succeed(new Set<OrgId>()) }
			expect(shadowDirectory(env, paid)).toBeDefined()
			expect(shadowDirectory({ ...env, MAPLE_REGION: "eu" }, paid)).toBeUndefined()
			expect(shadowDirectory({ ...env, MAPLE_ENVIRONMENT: "pr-1" }, paid)).toBeUndefined()
			expect(shadowDirectory({ ...env, MAPLE_AUTH_MODE: "self_hosted" }, paid)).toBeUndefined()
			expect(shadowDirectory({ ...env, CLERK_SECRET_KEY: Option.none() }, paid)).toBeUndefined()
			const h = harness(token, false, false)
			expect((await h.send(request)).status).toBe(401)
			expect((await h.send({ kind: "discover", offset: 0 })).status).toBe(401)
			expect(h.seen).toEqual([])
		}
		{
			// refuses requests without a configured worker token
			const h = harness("")
			expect((await h.send(request)).status).toBe(401)
			expect(h.seen).toEqual([])
		}
		{
			// requires US home region (default when omitted) and a distinct service token
			expect(shadowEligible({ regions: ["us"] })).toBe(true)
			expect(shadowEligible({ regions: ["eu"] })).toBe(false)
			expect(shadowEligible({})).toBe(true)
			const h = harness()
			for (const bearer of ["", "scraper", "customer-key"]) {
				expect((await h.send(request, bearer)).status).toBe(401)
			}
			expect(h.seen).toEqual([])
		}
		{
			// rechecks every read, including after a successful discovery
			const h = harness()
			const page = await h.send({ kind: "discover", offset: 0 })
			expect(await page.json()).toEqual({ orgs: ["org_a"], next: null, notified: ["org_a"] })
			expect((await h.send({ ...request, org: "org_b" })).status).toBe(403)
			for (const kind of ["traces", "context"]) {
				const response = await h.send({ ...request, kind })
				expect(response.status).toBe(200)
				expect(await response.json()).toEqual({ rows: [{ series: [] }] })
			}
			h.disable()
			expect((await h.send(request)).status).toBe(403)
			expect(h.seen).toEqual(["org_a", "org_a"])
		}
		{
			// answers a stored report when its sends never finish, inside the worker's wait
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
					() => Effect.succeed([]),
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
		}
		{
			// opens no span for a read, a report or anything below them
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
					Effect.succeed({ stored: 2 }).pipe(
						Effect.withSpan("SmartAlertsShadowService.recordReport"),
					),
				() =>
					Effect.succeed({ sent: 1, failed: 0, expired: 0 }).pipe(
						Effect.withSpan("SmartAlertsNotifier.notifyPending"),
					),
				() => Effect.succeed([]).pipe(Effect.withSpan("SmartAlertsShadowService.notifiedOrgs")),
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
			await Effect.succeed(1).pipe(
				Effect.withSpan("control"),
				Effect.withTracer(tracer),
				Effect.runPromise,
			)
			expect(spans).toHaveLength(1)
		}
	})
	it("answers discovery without the notified orgs when they cannot be read", async () => {
		const h = harness(token, false, true, false, false, true)
		const page = await h.send({ kind: "discover", offset: 0 })
		expect(page.status).toBe(200)
		expect(await page.json()).toEqual({ orgs: ["org_a"], next: null })
	})
	it("rejects caller SQL, arbitrary filters, invalid or unsettled windows", async () => {
		{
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
		}
		{
			// stores a report for an opted-in org and answers how many decisions it took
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
		}
		{
			// stores what the worker measured with a decision, and refuses evidence it cannot read
			const h = harness()
			const evidence = {
				metric: "p95 latency",
				value: 1840,
				unit: "ms",
				baseline: 560,
				windowMinutes: 5,
				signal: "latency",
				sampleCount: 32,
			}
			const withEvidence = {
				...report,
				events: [[end - 60, "warn", "maple-vcs-sync", "latency", evidence]],
			}
			expect((await h.send(withEvidence)).status).toBe(200)
			expect(h.reports[0]?.report.events).toEqual([
				{
					minute: end - 60,
					decision: "warn",
					service: "maple-vcs-sync",
					reason: "latency",
					evidence,
				},
			])
			for (const bad of [
				{ ...evidence, unit: "seconds" },
				{ ...evidence, value: "1840" },
				{ ...evidence, extra: true },
				{ ...evidence, sampleCount: 0 },
				{ ...evidence, signal: "bad signal" },
				null,
			]) {
				const body = { ...report, events: [[end - 60, "warn", "maple-vcs-sync", "latency", bad]] }
				expect((await h.send(body)).status).toBe(400)
			}
			expect(h.reports).toHaveLength(1)
		}
		{
			// refuses a report without the worker token, for another org, and after opt-out
			const h = harness()
			for (const bearer of ["", "scraper", "customer-key"]) {
				expect((await h.send(report, bearer)).status).toBe(401)
			}
			expect((await h.send({ ...report, org: "org_b" })).status).toBe(403)
			expect((await harness(token, false, false).send(report)).status).toBe(401)
			h.disable()
			expect((await h.send(report)).status).toBe(403)
			expect(h.reports).toEqual([])
		}
		{
			// sends what is unsent after each stored report, and a failed send still stores the report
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
		}
	})

	it("rejects a report outside its bounds and stores nothing", async () => {
		const h = harness()
		const event = (override: ReadonlyArray<unknown>) => ({
			events: [
				Arr.map([end - 60, "warn", "maple-api", "database_latency"], (v, i) => override[i] ?? v),
			],
		})
		const now = Math.floor(DateTime.toEpochMillis(DateTime.nowUnsafe()) / 1000)
		const old = Math.floor(now / 60) * 60 - 691200 - 60
		for (const override of [
			{ sql: "SELECT 1" },
			{ org: "org_a; DROP" },
			{ through: end + 1 },
			{ through: end + 600 },
			{ through: old, events: [] },
			{ warmup: 121 },
			{ warmup: -1 },
			{ warmup: 1.5 },
			{ version: "" },
			{ version: "25.0.0 shadow" },
			{ version: Str.repeat("v", 41) },
			{ events: Arr.makeBy(101, () => report.events[0]) },
			{ events: [[end - 60, "warn", "maple-api"]] },
			{ events: [[end - 60, "warn", "maple-api", "database_latency", "extra"]] },
			event([end - 59]),
			event([end]),
			event([end - 691200 - 60]),
			event([undefined, "silence"]),
			event([undefined, undefined, ""]),
			event([undefined, undefined, Str.repeat("s", 201)]),
			event([undefined, undefined, undefined, Str.repeat("r", 201)]),
		]) {
			expect(
				(await h.send({ ...report, ...override })).status,
				Str.slice(0, 80)(JSON.stringify(override)),
			).toBe(400)
		}
		expect(h.reports).toEqual([])
		// Pad a valid report with JSON whitespace so only the request size can reject it.
		const oversized = Str.padEnd(524_289)(JSON.stringify(report))
		expect((await h.sendRaw(oversized)).status).toBe(400)
		expect(h.reports).toEqual([])
		// The longest values the bounds allow are accepted.
		const widest = {
			...report,
			version: Str.repeat("v", 40),
			events: [[end - 691200, "diagnostic", Str.repeat("s", 200), Str.repeat("r", 200)]],
		}
		expect((await h.send(widest)).status).toBe(200)
		// So is a full report of the widest text: the body bound is above any valid report.
		const full = Arr.makeBy(100, () => [end - 60, "warn", Str.repeat("€", 200), Str.repeat("€", 200)])
		expect((await h.send({ ...report, events: full })).status).toBe(200)
		// A control character is six bytes once JSON escapes it, the most a code unit can take.
		const escaped = Arr.makeBy(100, () => [
			end - 60,
			"recurrence_review",
			Str.repeat("\u0001", 200),
			Str.repeat("\u0001", 200),
		])
		expect((await h.send({ ...report, events: escaped })).status).toBe(200)
		expect(h.reports).toHaveLength(3)
	})
})

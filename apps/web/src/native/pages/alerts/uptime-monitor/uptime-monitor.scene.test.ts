// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Array as Arr, Effect, Option, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { destinationRow, incidentRow, NOW } from "../../../../page/kit/alert-test-rows"
import { traceHref } from "../../../../page/kit/uptime/commands"
import {
	downMonitor,
	heartbeatMonitor,
	httpMonitor,
	MONITOR_RULE,
} from "../../../../page/kit/uptime/test-monitors"
import { ShowToast } from "../../../app-requests"
import { RefreshUptimeStats } from "../../../queries/uptime"
import { CheckMonitorNow, ToggleMonitorEnabled, UptimeMonitorMessage as Msg } from "./messages"
import {
	button,
	checkStats,
	given,
	hrefTo,
	incidentAlert,
	inside,
	link,
	region,
	run,
	sample,
	text,
} from "./scene"
import { failure, TCP } from "./states"

const breakdown = region("Response time breakdown")
const checks = region("Checks")
const windowGroup = HtmlLocator.role("group", { name: "Window" })
const A = Str.repeat(32)("a")
const B = Str.repeat(32)("b")
const C = Str.repeat(32)("c")
const D = Str.repeat(32)("d")
const HOUR_AGO = NOW - 3_600_000

const statsArgs = (info: ReadonlyArray<{ readonly name: string; readonly args: unknown }>) =>
	Option.getOrUndefined(
		Option.map(
			Arr.findFirst(info, (entry) => entry.name === "stats"),
			(entry) => entry.args,
		),
	)

describe("uptime monitor page", () => {
	it("reads the monitor by the id in the URL; an id that is not a monitor's reads nothing and says so", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					const monitor = Arr.findFirst(s.queryInfo, (entry) => entry.name === "monitor")
					expect(Option.getOrThrow(monitor).args).toMatchObject({ monitorId: httpMonitor().id })
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ rawMonitorId: "nope", monitor: null })
					s.expect(text("Monitor not found")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a down monitor leads with what it returns and links the failing trace and its rule's open incident", async () => {
		const incident = incidentRow({
			signal_type: "uptime",
			rule_id: MONITOR_RULE,
			rule_name: "Renamed since",
			group_key: "__total__",
		})
		const otherRule = incidentRow({
			id: "0199a003-0000-7000-8000-000000000009",
			signal_type: "uptime",
			rule_name: downMonitor().name,
		})
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ monitor: downMonitor(), incidents: [otherRule, incident] })
					// All of it sits in one alert block, not a panel that collapses in the page column.
					s.expect(inside(incidentAlert, text("Returning 503 since 11:54:00 AM"))).toExist()
					s.expect(inside(incidentAlert, text("Service Unavailable"))).toExist()
					s.expect(inside(incidentAlert, link("Open failing trace"))).toHaveAttribute(
						"href",
						"/traces/7f3c000000000000000000000000a91e",
					)
					s.expect(inside(incidentAlert, link("Open incident"))).toHaveAttribute(
						"href",
						`/alerts/incidents/${incident.id}`,
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an up monitor has no incident block, and the setup names its destinations", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ destinations: [destinationRow({ name: "PagerDuty oncall" })] })
					s.expect(incidentAlert).toBeAbsent()
					s.expect(text("Open failing trace")).toBeAbsent()
					s.expect(text("PagerDuty oncall")).toExist()
					s.expect(link("View all checks in Traces")).toHaveAttribute(
						"href",
						"/traces?services=%5B%22maple-uptime%22%5D",
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a probed monitor reads its last 24 hours of checks; a heartbeat reads none; a window reads once", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					expect(statsArgs(s.queryInfo)).toMatchObject({ window: "24h", withPhases: true })
					s.click(inside(windowGroup, button("7d"))).keepPending("stats")
					expect(statsArgs(s.queryInfo)).toMatchObject({ window: "7d" })
					// The same window again asks nothing new.
					s.click(inside(windowGroup, button("7d")))
					expect(statsArgs(s.queryInfo)).toMatchObject({ window: "7d" })
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ monitor: heartbeatMonitor() })
					expect(statsArgs(s.queryInfo)).toBeUndefined()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the figures read the window's checks: uptime, how many failed, and P50, P95 and P99", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						stats: checkStats({ checks: 96, failures: 2, p50Ms: 121, p95Ms: 310, p99Ms: 884 }),
					})
					s.expect(text("97.92%")).toExist()
					s.expect(text("96 checks, 2 failed")).toExist()
					s.expect(text("121 ms")).toExist()
					s.expect(text("310 ms")).toExist()
					s.expect(text("884 ms")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("every check in the window is a bar linking its trace; hovering one shows what it returned", async () => {
		const samples = [
			sample(30, { traceId: A }),
			sample(10, {
				ok: false,
				durationMs: 10_000,
				statusCode: null,
				error: "Connection refused",
				traceId: B,
			}),
		]
		const plot = HtmlLocator.role("img", { name: "2 checks over the last hour, 1 failed" })
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						stats: checkStats({
							window: "1h",
							windowStartMs: HOUR_AGO,
							samples,
							checks: 2,
							failures: 1,
						}),
						model: { window: "1h" },
					})
					s.expect(plot).toExist()
					s.expect(hrefTo(traceHref(A))).toExist()
					s.fire(hrefTo(traceHref(B)), "pointerenter")
					s.expect(text("Failed")).toExist()
					s.expect(text("10.00 s")).toExist()
					s.expect(text("Click to open the trace")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("hovering a timed check lists where its time went", async () => {
		const phases = { dnsMs: 1.2, connectMs: 3, tlsMs: 5, ttfbMs: 40, transferMs: 0.4 }
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						stats: checkStats({ samples: [sample(30, { traceId: C, phases })], checks: 1 }),
					})
					s.fire(hrefTo(traceHref(C)), "pointerenter")
					s.expect(text("1.2 ms")).toExist()
					s.expect(text("40 ms")).toExist()
					s.expect(text("TTFB")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the Checks table filters to the window's failed checks, newest first, with why each failed", async () => {
		const failedOld = sample(50, {
			ok: false,
			statusCode: 503,
			error: "Expected 2xx, got 503",
			traceId: C,
		})
		const failedNew = sample(10, { ok: false, statusCode: 503, error: "Upstream timed out", traceId: B })
		const passed = sample(30, { traceId: A })
		const pickFailed = inside(checks, button("Failed"))
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						stats: checkStats({
							samples: [failedOld, passed, failedNew],
							failedSamples: [failedNew, failedOld],
						}),
					})
					s.click(pickFailed)
					s.expect(inside(checks, text("Upstream timed out"))).toExist()
					s.expect(inside(checks, text("Expected 2xx, got 503"))).toExist()
					s.expect(inside(checks, text("2 failed checks in the last 24 hours"))).toExist()
					s.expect(inside(checks, hrefTo(traceHref(B)))).toExist()
					s.expect(inside(checks, hrefTo(traceHref(A)))).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ stats: checkStats({ samples: [passed] }) })
					s.click(pickFailed)
					s.expect(inside(checks, text("No failed checks in the last 24 hours"))).toExist()
				}),
			),
		).resolves.toBeUndefined()
		// A failure older than the capped check list still lists: it is read on its own.
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						stats: checkStats({
							samples: [passed],
							failedSamples: [
								sample(3_000, { ok: false, error: "TLS handshake failed", traceId: D }),
							],
						}),
					})
					s.click(pickFailed)
					s.expect(inside(checks, text("TLS handshake failed"))).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a check list that failed to load says so, and Try again reads the checks again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ stats: checkStats({ samplesFailed: true, checks: 4 }) })
					s.expect(text("Couldn't load the checks. The other figures are unaffected.")).toExist()
					s.click(button("Try again")).expectExact(RefreshUptimeStats)
					s.resolve(RefreshUptimeStats, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a check far slower than the rest sits on the top edge and the legend says why", async () => {
		// Enough steady checks that their P99 sets the axis, not the one timeout.
		const steady = Arr.makeBy(150, (index) =>
			sample(60 + index, { durationMs: 150, traceId: Str.padStart(32, "0")(String(index)) }),
		)
		const samples = [...steady, sample(5, { durationMs: 9_000, traceId: Str.repeat(32)("f") })]
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ stats: checkStats({ samples, checks: samples.length }) })
					s.expect(text("200 ms")).toExist()
					s.expect(text("Slower than 200 ms")).toExist()
					s.expect(hrefTo(traceHref(Str.repeat(32)("f")))).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("switching windows keeps the old figures labelled with their own window until the new ones land", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						stats: checkStats({ checks: 96, p50Ms: 121, p95Ms: 310, p99Ms: 884 }),
					})
					s.click(inside(windowGroup, button("7d")))
					s.expect(text("last 24 hours")).toExist()
					s.expect(text("last 7 days")).toBeAbsent()
					s.expect(
						inside(
							breakdown,
							text("No timed checks in the last 24 hours. Newer checks record each phase."),
						),
					).toExist()
					s.keepPending("stats")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a chart runtime that fails to load says so in both charts instead of loading forever", async () => {
		const phases = [
			{
				bucket: new Date(HOUR_AGO).toISOString(),
				timedChecks: 1,
				dnsMs: 1,
				connectMs: 1,
				tlsMs: 1,
				ttfbMs: 1,
				transferMs: 0,
			},
		]
		const note = "The chart couldn't load. Reload the page to try again."
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ charts: "failed", stats: checkStats({ checks: 4, phases }) })
					s.expect(inside(breakdown, text(note))).toExist()
					// The response time panel says it too.
					s.expect(text(note)).toHaveCount(2)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an HTTP monitor's breakdown says when it has no timings, or when its read failed", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ stats: checkStats({ checks: 4 }) })
					s.expect(
						inside(
							breakdown,
							text("No timed checks in the last 24 hours. Newer checks record each phase."),
						),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ stats: checkStats({ checks: 4, phasesFailed: true }) })
					s.expect(
						inside(
							breakdown,
							text("Couldn't load the breakdown. The other figures are unaffected."),
						),
					).toExist()
					s.expect(text("4 checks, 0 failed")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed stats read says so in the charts and Try again reads it again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ stats: failure })
					s.expect(text("Couldn't load response times")).toExist()
					s.click(inside(breakdown, button("Try again"))).expectExact(RefreshUptimeStats)
					s.resolve(RefreshUptimeStats, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a TCP monitor has response times but no phase breakdown", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ monitor: TCP })
					s.expect(text("Response time")).toExist()
					s.expect(text("Response time breakdown")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("before destinations sync, the setup counts them instead of calling them unavailable", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ destinations: null })
					s.expect(text("1 destination")).toExist()
					s.expect(text("Unavailable destination")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the last check shows the status code, with the error on its own line", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ monitor: downMonitor() })
					s.expect(text("503")).toExist()
					s.expect(text("503 Service Unavailable")).toBeAbsent()
					s.expect(text("2 failures in a row")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a heartbeat has no response time, expects its schedule and grace, and shows its ping lines", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ monitor: heartbeatMonitor() })
					s.expect(text("Response time")).toBeAbsent()
					s.expect(text("every 1d, 30m grace")).toExist()
					s.expect(HtmlLocator.label("Ping URL")).toHaveValue(
						"https://ingest.maple.dev/uptime/hb/abc123",
					)
					s.expect(HtmlLocator.label("When the job fails")).toHaveValue(
						"curl -fsS -m 10 --retry 3 https://ingest.maple.dev/uptime/hb/abc123/fail",
					)
					s.expect(button("Check now")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Check now runs the saved config once and toasts the first failed assertion", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.click(button("Check now")).expectExact(CheckMonitorNow)
					s.resolve(
						CheckMonitorNow,
						Msg.SucceededCheckMonitorNow({
							result: {
								object: "uptime_monitor.test_result",
								ok: false,
								status_code: 500,
								duration_ms: 120,
								failed_assertion: "Status code 500 is not 2xx",
								error: null,
								headers: {},
								body_prefix: null,
								body_truncated: false,
							},
						}),
					).expectExact(ShowToast)
					expect(s.pending[0]?.command.args).toEqual({
						type: "error",
						title: "Check failed",
						description: "Status code 500 is not 2xx",
					})
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Pause sends the PATCH once and says what it did", async () => {
		const monitor = httpMonitor()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ monitor })
					s.click(button("Pause")).expectExact(ToggleMonitorEnabled)
					expect(s.pending[0]?.command.args).toMatchObject({
						monitorId: monitor.id,
						enabled: false,
					})
					s.resolve(
						ToggleMonitorEnabled,
						Msg.SucceededToggleMonitor({ monitor: { ...monitor, enabled: false } }),
					).expectExact(ShowToast)
					expect(s.pending[0]?.command.args).toMatchObject({
						type: "success",
						title: "Monitor paused",
					})
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})

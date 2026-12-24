import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { ShowToast } from "../../../app-requests"
import { RefreshUptimeMonitor, RefreshUptimeStats } from "../../../queries/uptime"
import { monitorOf } from "./def"
import { uptimeMonitorFixtureProps } from "./fixtures"
import { CheckMonitorNow, ReadUptimeClock, UptimeMonitorMessage } from "./messages"
import { Effect, Option, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { describe, expect, it } from "vitest"
import { incidentRow, NOW, ORG } from "../../../kit/alert-test-rows"
import { traceHref } from "../../../kit/uptime/commands"
import {
	downMonitor,
	heartbeatMonitor,
	httpMonitor,
	MONITOR_RULE,
	pausedMonitor,
} from "../../../kit/uptime/test-monitors"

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

const checks = region("Checks")

const A = Str.repeat(32)("a")
const B = Str.repeat(32)("b")
const C = Str.repeat(32)("c")
const D = Str.repeat(32)("d")
const HOUR_AGO = NOW - 3_600_000

describe("uptime monitor page", () => {
	it("only a monitor whose checks are spans links to Traces", async () => {
		const tracesLink = inside(checks, link("View all checks in Traces"))
		await expect(
			run(
				Effect.gen(function* () {
					const probed = yield* given()
					probed.expect(tracesLink).toExist()
					const heartbeat = yield* given({ monitor: heartbeatMonitor() })
					heartbeat.expect(tracesLink).toBeAbsent()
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

		// every check in the window is a bar linking its trace; hovering one shows what it returned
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
					s.expect(text("10.00s")).toExist()
					s.expect(text("Click to open the trace")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// hovering a timed check lists where its time went
		const phases = { dnsMs: 1.2, connectMs: 3, tlsMs: 5, ttfbMs: 40, transferMs: 0.4 }
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						stats: checkStats({ samples: [sample(30, { traceId: C, phases })], checks: 1 }),
					})
					s.fire(hrefTo(traceHref(C)), "pointerenter")
					s.expect(text("1.2ms")).toExist()
					s.expect(text("40ms")).toExist()
					s.expect(text("TTFB")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a check still shows what it returned after a failed stats poll", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						stats: checkStats({ samples: [sample(30, { traceId: A })], checks: 1 }),
					})
					s.subscription("uptime-monitor-poll:true", UptimeMonitorMessage.TickedPoll())
					s.resolve(ReadUptimeClock, UptimeMonitorMessage.ReadClock({ nowMs: NOW }))
					s.resolve(RefreshUptimeMonitor, Component.noop)
					s.resolve(RefreshUptimeStats, Component.noop)
					s.loadFailed("stats", toLoadFailure("offline"))
					s.fire(hrefTo(traceHref(A)), "pointerenter")
					s.expect(text("Click to open the trace")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("another monitor's checks are not shown while this one's load", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const stats = checkStats({ samples: [sample(30, { traceId: A })], checks: 1 })
					const own = yield* given({ stats })
					own.expect(hrefTo(traceHref(A))).toExist()
					const other = yield* given({ stats, statsMonitorId: downMonitor().id })
					other.expect(hrefTo(traceHref(A))).toBeAbsent()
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

		// a paused monitor promises no check
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ monitor: pausedMonitor(), stats: checkStats() })
					s.expect(text("No checks in the last 24 hours. This monitor is paused.")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// a heartbeat has no response time, expects its schedule and grace, and shows its ping lines
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ monitor: { ...heartbeatMonitor(), destination_ids: [] } })
					s.expect(text("Response time")).toBeAbsent()
					s.expect(text("every 1d, 30m grace")).toExist()
					s.expect(text("Nobody yet. The incident still opens in the inbox.")).toExist()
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

	it("an open page asks for the monitor again, and a failed poll keeps it on screen", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ stats: checkStats({ checks: 3 }), charts: "failed" })
					s.subscription("uptime-monitor-poll:true", UptimeMonitorMessage.TickedPoll())
					s.expectExact(ReadUptimeClock, RefreshUptimeMonitor, RefreshUptimeStats)
					s.resolve(ReadUptimeClock, UptimeMonitorMessage.ReadClock({ nowMs: NOW + 60_000 }))
						.resolve(RefreshUptimeMonitor, Component.noop)
						.resolve(RefreshUptimeStats, Component.noop)
					const stale = Locator.text("Couldn't refresh this monitor", { exact: false })
					s.expect(stale).toBeAbsent()
					// there before it has anything to say, or a screen reader would not announce it
					s.expect(HtmlLocator.role("status")).toExist()
					s.loadFailed("stats", toLoadFailure("offline"))
					const oldFigures = Locator.text("these figures may be old", { exact: false })
					s.expect(Locator.and(HtmlLocator.role("status"), oldFigures)).toExist()
					s.expect(region("Checks")).toExist()
					s.loadFailed("monitor", toLoadFailure("offline"))
					s.expect(oldFigures).toBeAbsent()
					s.expect(text("Couldn't load the monitor")).toBeAbsent()
					s.expect(Locator.and(HtmlLocator.role("status"), stale)).toExist()
					s.expect(region("Checks")).toExist()
					s.click(button("Check now"))
					s.expectExact(CheckMonitorNow)
					s.resolve(
						CheckMonitorNow,
						UptimeMonitorMessage.FailedCheckMonitorNow({ failure: toLoadFailure("offline") }),
					)
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
		const failed = AsyncResult.fail(toLoadFailure("offline"), {
			previousSuccess: Option.some(AsyncResult.success(httpMonitor())),
		})
		const props = uptimeMonitorFixtureProps(ORG, { monitor: { ok: httpMonitor() } })
		expect(monitorOf(props, failed)?.name).toBe(httpMonitor().name)
		// the last value of another monitor is not this page's
		expect(monitorOf({ ...props, monitorId: "upmon_other" }, failed)).toBeNull()
	})
})

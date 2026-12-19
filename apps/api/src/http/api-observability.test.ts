import { expect, it } from "vitest"
import { Effect } from "effect"
import { Headers, HttpMiddleware, HttpServerRequest, UrlParams } from "effect/http"
import { ApiObservabilityLive, loggablePath } from "./api-observability"

const tracedFor = (url: string, method = "GET") =>
	Effect.gen(function* () {
		const disabled = yield* HttpMiddleware.TracerDisabledWhen
		return !disabled(HttpServerRequest.fromWeb(new Request(`https://api.maple.dev${url}`, { method })))
	}).pipe(Effect.provide(ApiObservabilityLive), Effect.runSync)

it("ApiObservabilityLive", () => {
	// The ping routes redact the token themselves; a path no route matches would record it.
	// traces heartbeat pings but no other method or path under /hb/
	expect.soft(tracedFor("/hb/abc123secret")).toBe(true)
	expect.soft(tracedFor("/hb/abc123secret/fail", "POST")).toBe(true)
	expect.soft(tracedFor("/hb/abc123secret?source=cron")).toBe(true)
	expect.soft(tracedFor("/hb/abc123secret/typo")).toBe(false)
	expect.soft(tracedFor("/hb/abc123secret/fail/again")).toBe(false)
	expect.soft(tracedFor("/hb/abc123secret", "HEAD")).toBe(false)
	expect.soft(tracedFor("/hb/abc123secret%zz")).toBe(false)
	expect.soft(tracedFor("/hb/abc%41123secret/fail", "POST")).toBe(false)
	expect.soft(tracedFor("/hb/abc123secret/fail", "PUT")).toBe(false)

	// The feed's link is its only credential, and a calendar app polls it for months.
	// records no server span for an on-call calendar feed, whatever follows the prefix
	expect.soft(tracedFor("/calendar/oncall/mcal_abc123secret.ics")).toBe(false)
	expect.soft(tracedFor("/calendar/oncall/mcal_abc123secret.ics?x=1")).toBe(false)
	expect.soft(tracedFor("/calendar/oncall/mcal_abc123secret/typo", "POST")).toBe(false)
	expect.soft(tracedFor("/calendar/oncallers")).toBe(true)
	// Spellings the router still routes to the feed.
	expect.soft(tracedFor("/Calendar/OnCall/mcal_abc123secret.ics")).toBe(false)
	expect.soft(tracedFor("//calendar/oncall/mcal_abc123secret.ics")).toBe(false)
	expect.soft(tracedFor("/calendar//oncall/mcal_abc123secret.ics")).toBe(false)

	// The shadow worker scores an org's spans, Maple's own org included.
	// records no server span for a Smart Alerts shadow read
	expect.soft(tracedFor("/api/internal/smart-alerts", "POST")).toBe(false)
	expect.soft(tracedFor("/api/internal/smart-alerts-other", "POST")).toBe(true)

	// writes a request path to the logs without the credential it holds
	expect.soft(loggablePath("/calendar/oncall/mcal_abc123secret.ics")).toBe("/calendar/oncall/[redacted]")
	expect
		.soft(loggablePath("/Calendar//oncall/mcal_abc123secret.ics?x=1"))
		.toBe("/Calendar//oncall/[redacted]?x=1")
	expect.soft(loggablePath("/hb/abc123secret/fail")).toBe("/hb/[redacted]/fail")
	expect.soft(loggablePath("/v2/alerts/rules")).toBe("/v2/alerts/rules")

	// The audit log is filtered by a member's email. The span of that request is kept for weeks
	// and read by people who cannot open the audit log.
	{
		// keeps an audit actor filter out of the URL a server span records
		const recorded = Effect.gen(function* () {
			const names = yield* UrlParams.CurrentRedactedNames
			return UrlParams.redactUrl(
				"https://api.maple.dev/internal/audit-trail/events?actor=ada%40acme.test&category=membership&sig=abc",
				names,
			)
		}).pipe(Effect.provide(ApiObservabilityLive), Effect.runSync)

		expect.soft(recorded).not.toContain("ada")
		expect.soft(recorded).toContain("category=membership")
		// Effect's own defaults still apply.
		expect.soft(recorded).not.toContain("abc")
	}
	{
		// keeps PromQL text out of the URL a server span records
		const recorded = Effect.gen(function* () {
			const names = yield* UrlParams.CurrentRedactedNames
			return UrlParams.redactUrl(
				"https://api.maple.dev/api/v2/prometheus/api/v1/series?match%5B%5D=up%7Buser%3D%22ada%22%7D&query=rate(x%7Bcustomer%3D%22acme%22%7D%5B5m%5D)&step=60",
				names,
			)
		}).pipe(Effect.provide(ApiObservabilityLive), Effect.runSync)

		expect.soft(recorded).not.toContain("ada")
		expect.soft(recorded).not.toContain("acme")
		expect.soft(recorded).toContain("step=60")
	}

	// still traces ordinary API routes
	expect.soft(tracedFor("/api/v2/uptime_monitors")).toBe(true)
	expect.soft(tracedFor("/hbx")).toBe(true)

	// suppresses tracing for mixed-case and repeated-slash credential paths
	expect.soft(tracedFor("//api/integrations/github/callback?code=secret")).toBe(false)
	expect.soft(tracedFor("/API//integrations//slack/callback?code=secret")).toBe(false)
	expect.soft(tracedFor("/OAUTH//chat//slack//identity//callback?code=secret")).toBe(false)
	expect.soft(tracedFor("//api//email//unsubscribe?token=secret")).toBe(false)
	expect.soft(tracedFor("/API/Email/Unsubscribe?token=secret")).toBe(false)
	expect.soft(tracedFor("//hb/abc123secret")).toBe(false)
	expect.soft(tracedFor("/HB/abc123secret")).toBe(false)

	{
		// redacts x-planetscale-signature alongside other webhook signature headers
		const redacted = Headers.CurrentRedactedNames.pipe(
			Effect.provide(ApiObservabilityLive),
			Effect.runSync,
		)
		expect.soft(redacted).toContain("x-planetscale-signature")
	}
})

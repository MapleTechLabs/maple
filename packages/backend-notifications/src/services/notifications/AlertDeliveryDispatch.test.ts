import type { AlertDestinationRow } from "@maple/db/tables"
import { OrgId } from "@maple/primitives"
import {
	AlertDeliveryError,
	AlertDeliveryRejectedError,
	AlertDestinationId,
	UNGROUPED_GROUP_KEY,
} from "@maple/domain/http"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Fiber, Schema, Array as Arr, String as Str, Option } from "effect"
import { TestClock } from "effect/testing"
import {
	buildAlertRuleUrl,
	buildDiscordEmbedsFromTemplate,
	buildSummaryLine,
	buildTelegramText,
	buildTelegramTextFromTemplate,
	buildTemplateContext,
	renderTitleBody,
	truncateTelegramHtml,
	type DispatchContext,
} from "./AlertDeliveryDispatch"
import { dispatchDelivery as dispatchDeliveryRaw } from "./delivery/dispatch"
import {
	flowHandoffNote,
	manualResolveNote,
	RULE_CHANGED_RESOLVE_DETAIL,
	SILENT_GROUP_RESOLVE_DETAIL,
} from "./delivery/resolution-notes"
import { FetchHttpClient } from "effect/http"
import type { EffectTransportDeps } from "./delivery/Transport"
import {
	formatAlertHeadline,
	formatObservedSummary,
	formatRuleWindow,
	formatSignalMetric,
	truncate,
	type TemplateRenderContext,
} from "./alert-formatting"
import { resolveSignalDisplay } from "./alert-signal-display"
import { renderTemplate } from "./alert-templating/renderer"
import { DEFAULT_BODY_TEMPLATE, DEFAULT_TITLE_TEMPLATE } from "./alert-templating/defaultTemplates"

type DispatchArgs = Parameters<typeof dispatchDeliveryRaw>

/** The runtime provides the HTTP client; each test fakes the wire as `FetchHttpClient.Fetch`. */
const dispatchDelivery = (
	context: DispatchArgs[0],
	payloadJson: DispatchArgs[1],
	fetchFn: typeof fetch,
	...rest: [DispatchArgs[2], DispatchArgs[3], DispatchArgs[4], DispatchArgs[5]]
) =>
	dispatchDeliveryRaw(context, payloadJson, ...rest).pipe(
		Effect.provide(FetchHttpClient.layer),
		Effect.provideService(FetchHttpClient.Fetch, fetchFn),
	)

/** Chat posts must not happen for these destinations. */
const failingChatPost = () =>
	Effect.fail(new AlertDeliveryError({ message: "unexpected postChatAlert", destinationType: "chat" }))

/** These tests send to no Linear destination. */
const unusedLinear: EffectTransportDeps["linear"] = {
	request: () =>
		Effect.fail(new AlertDeliveryError({ message: "unexpected Linear call", destinationType: "linear" })),
	findThread: () =>
		Effect.fail(new AlertDeliveryError({ message: "unexpected Linear call", destinationType: "linear" })),
	saveThread: () =>
		Effect.fail(new AlertDeliveryError({ message: "unexpected Linear call", destinationType: "linear" })),
	features: () =>
		Effect.fail(new AlertDeliveryError({ message: "unexpected Linear call", destinationType: "linear" })),
}

const baseContext: TemplateRenderContext = {
	ruleId: "rule_1",
	ruleName: "Checkout error rate",
	eventType: "trigger",
	severity: "critical",
	signalType: "error_rate",
	comparator: "gt",
	threshold: 0.05,
	thresholdUpper: null,
	value: 0.08,
	sampleCount: 1200,
	groupKey: null,
	windowMinutes: 5,
	incidentId: "inc_1",
	incidentStatus: "open",
	dedupeKey: "dedupe_1",
	template: null,
	sentAtMs: Date.parse("2026-06-02T00:00:00.000Z"),
}

/**
 * A range rule (`between`) — the only shape that populates `thresholdUpper`, and
 * therefore the only one that renders the default body's `{{#if thresholdUpper}}`
 * clause and the "inside the …–… range" breach phrase.
 */
const rangeContext: TemplateRenderContext = {
	...baseContext,
	ruleName: "Checkout error-rate band",
	comparator: "between",
	threshold: 0.01,
	thresholdUpper: 0.05,
}

const LINK = "https://web.localhost/alerts"
const CHAT = "https://web.localhost/alerts/rule_1"
const DESTINATION_ID = Schema.decodeSync(AlertDestinationId)("7c6b5a49-3821-4e0f-9d8c-7b6a59483726")

/** Dispatch deps for non-email destinations — email sends must not happen. */
const noEmailDeps: EffectTransportDeps = {
	postChatAlert: failingChatPost,
	linear: unusedLinear,
	sendEmail: () =>
		Effect.fail(new AlertDeliveryError({ message: "unexpected sendEmail", destinationType: "email" })),
}

it("buildAlertRuleUrl", () => {
	// opens the rule page
	assert.equal(
		buildAlertRuleUrl("https://web.localhost", baseContext),
		"https://web.localhost/alerts/rule_1",
	)

	{
		// encodes a rule id that is not URL-safe
		const url = buildAlertRuleUrl("https://web.localhost", { ruleId: "a/b?c", eventType: "trigger" })
		assert.equal(url, "https://web.localhost/alerts/a%2Fb%3Fc")
	}
	{
		// opens the alerts list for a test notification, whose rule does not exist
		const url = buildAlertRuleUrl("https://web.localhost", { ...baseContext, eventType: "test" })
		assert.equal(url, "https://web.localhost/alerts")
	}
})

describe("buildTemplateContext", () => {
	const ctx = buildTemplateContext(baseContext, LINK, CHAT)

	it("exposes pre-formatted variables", () => {
		assert.strictEqual(ctx["rule.name"], "Checkout error rate")
		assert.strictEqual(ctx.severity, "critical")
		assert.strictEqual(ctx["signal.label"], "Error Rate")
		assert.strictEqual(ctx["event.label"], "Triggered")
		assert.strictEqual(ctx["comparator.label"], ">")
		// error_rate values render as percentages
		assert.strictEqual(ctx.value, "8%")
		assert.strictEqual(ctx.threshold, "5%")
		assert.strictEqual(ctx["observed.summary"], "8% > 5%")
		assert.strictEqual(ctx.window, "5m")
		assert.strictEqual(ctx.group, "all")
		assert.strictEqual(ctx["links.app"], LINK)
		assert.strictEqual(ctx["links.chat"], CHAT)
		assert.strictEqual(ctx.sentAt, "2026-06-02T00:00:00.000Z")

		// leaves thresholdUpper empty for non-range comparators
		assert.strictEqual(ctx.thresholdUpper, "")

		// renders the ungrouped sentinel as `all`, never as `__total__`
		const ungrouped = buildTemplateContext({ ...baseContext, groupKey: UNGROUPED_GROUP_KEY }, LINK, CHAT)
		assert.strictEqual(ungrouped.group, "all")

		// renders the default templates without any missing variables
		const title = renderTemplate(DEFAULT_TITLE_TEMPLATE, ctx)
		const body = renderTemplate(DEFAULT_BODY_TEMPLATE, ctx)
		assert.deepStrictEqual(title.missing, [])
		assert.deepStrictEqual(body.missing, [])
		assert.include(title.text, "Checkout error rate")
		assert.include(title.text, "Triggered")
		assert.include(body.text, "Error Rate is *8%* (> 5%) over the last 5m.")
		assert.include(body.text, "*Severity:* critical · *Group:* all")
	})

	describe("range comparators", () => {
		const range = buildTemplateContext(rangeContext, LINK, CHAT)

		it("formats both bounds and the range observed summary and renders the default body's upper-bound clause", () => {
			assert.strictEqual(range["comparator.label"], "between")
			assert.strictEqual(range.threshold, "1%")
			assert.strictEqual(range.thresholdUpper, "5%")
			assert.strictEqual(range["observed.summary"], "8% between 1% and 5%")

			const body = renderTemplate(DEFAULT_BODY_TEMPLATE, range)
			assert.deepStrictEqual(body.missing, [])
			assert.include(body.text, "Error Rate is *8%* (between 1% and 5%) over the last 5m.")
		})
	})
})

describe("buildSummaryLine", () => {
	const bold = (context: TemplateRenderContext) => buildSummaryLine(context, (value) => `*${value}*`)

	/**
	 * Regression: a query-driven rule used to render its query-kind enum as the
	 * metric name and its value as a bare unpunctuated integer —
	 * "*builder_query* is *1041923*".
	 */
	it("says a breach without a value is a window with no data", () => {
		{
			const line = bold({ ...baseContext, value: null })
			assert.include(line, "has no data over the last")
			assert.notInclude(line, "n/a")
		}
		{
			// names what a builder_query rule measures instead of its query kind
			const line = bold({
				...baseContext,
				ruleName: "Slow DB queries",
				signalType: "builder_query",
				signalDisplay: { label: "p95(duration)", unit: "ms" },
				threshold: 500000,
				value: 1041923,
			})
			assert.include(line, "*p95(duration)* is *1,041,923ms*")
			assert.include(line, "above the 500,000ms threshold")
			assert.notInclude(line, "builder_query")
		}
		{
			// resolves a metrics rule's name from its stored draft, end to end
			const line = bold({
				...baseContext,
				ruleName: "DB duration",
				signalType: "builder_query",
				signalDisplay: resolveSignalDisplay({
					signalType: "builder_query",
					queryBuilderDraft: {
						id: "q1",
						name: "Query A",
						dataSource: "metrics",
						aggregation: "sum",
						metricName: "db.query.duration",
					},
				}),
				threshold: 500000,
				value: 1041923,
			})
			assert.include(line, "*sum(db.query.duration)* is *1,041,923*")
			assert.include(line, "above the 500,000 threshold")
		}
		{
			// says why an incident closed when no check said so, not that it is back within its threshold
			const notes = [
				SILENT_GROUP_RESOLVE_DETAIL,
				RULE_CHANGED_RESOLVE_DETAIL,
				manualResolveNote("Dana Kim"),
				flowHandoffNote(["Checkout"]),
				"Resolved: the flow was deleted",
			]
			const resolves = Arr.map(notes, (detail) => ({
				...baseContext,
				eventType: "resolve" as const,
				value: null,
				detail,
			}))
			assert.deepStrictEqual(
				Arr.map(resolves, (context) => buildSummaryLine(context, (value) => value)),
				notes,
			)
			// Email and Discord have no summary line: their "Observed" row says it.
			assert.deepStrictEqual(Arr.map(resolves, formatObservedSummary), notes)
		}
		{
			// a recovered value is not claimed to breach, and a small rate keeps its digits
			const rate = {
				signalType: "error_rate",
				comparator: "gt",
				thresholdUpper: null,
				detail: null,
			} as const
			const observed = (eventType: "trigger" | "resolve", value: number, threshold: number) =>
				formatObservedSummary({ ...rate, eventType, value, threshold })
			assert.strictEqual(observed("trigger", 0.052, 0.05), "5.2% > 5%")
			assert.strictEqual(observed("resolve", 0.012, 0.05), "1.2% (threshold > 5%)")
			assert.strictEqual(observed("trigger", 0.0004, 0.0002), "0.04% > 0.02%")
			assert.strictEqual(observed("trigger", 0.00004, 0.00002), "0.0040% > 0.0020%")
			assert.strictEqual(observed("trigger", 2e-9, 1e-9), "0.00000020% > 0.00000010%")
		}
	})
})

describe("uptime certificate notifications", () => {
	const certificateContext: TemplateRenderContext = {
		...baseContext,
		ruleName: "Checkout health",
		signalType: "uptime",
		comparator: "gte",
		threshold: 0.5,
		value: 0.5,
		sampleCount: 1,
		severity: "warning",
		groupKey: "__tls_certificate__",
		detail: "Certificate for checkout.example.com expires in 9 days (2026-11-24)",
	}

	it("headlines the certificate, never that the monitor is down", () => {
		assert.deepStrictEqual(
			Arr.map(["trigger", "renotify"] as const, (eventType) =>
				formatAlertHeadline({ ...certificateContext, eventType }),
			),
			["Checkout health: certificate expires soon", "Checkout health: certificate still expiring"],
		)
		assert.strictEqual(
			formatAlertHeadline({ ...certificateContext, eventType: "resolve", value: 0 }),
			"Checkout health: certificate renewed",
		)
		// Resolved by hand or by a config change: nothing measured, so nothing was renewed.
		assert.strictEqual(
			formatAlertHeadline({ ...certificateContext, eventType: "resolve", value: null }),
			"Checkout health: Resolved",
		)
		// The monitor's own group still reads as an outage.
		assert.strictEqual(
			formatAlertHeadline({
				...certificateContext,
				groupKey: "__total__",
				value: 1,
				eventType: "trigger",
			}),
			"Checkout health is down",
		)
	})
})

describe("anomaly notifications", () => {
	const anomalyContext: TemplateRenderContext = {
		...baseContext,
		ruleName: "Anomaly detection",
		signalType: "anomaly",
		comparator: "gte",
		threshold: 2,
		value: 2,
		sampleCount: 1,
		groupKey: "error_rate:production:checkout",
		detail: "error rate 4.2% vs baseline 0.3% in checkout (production)",
	}

	it("leads with the detector's sentence, never the severity code it compares", () => {
		const texts = [
			formatAlertHeadline(anomalyContext),
			buildSummaryLine(anomalyContext, (value) => value),
			formatObservedSummary(anomalyContext),
		]
		assert.deepStrictEqual(texts, [
			"Critical anomaly: error rate 4.2% vs baseline 0.3% in checkout (production)",
			"Error rate 4.2% vs baseline 0.3% in checkout (production).",
			"error rate 4.2% vs baseline 0.3% in checkout (production)",
		])
		Arr.forEach(texts, (text) => assert.notInclude(text, ">= 2"))

		// shows the anomaly's service and environment as its group, never its incident id
		const keyedById = { ...anomalyContext, groupKey: "00000000-0000-4000-8000-00000000a001" }
		const labelled = buildTemplateContext(
			{ ...keyedById, groupLabel: "checkout (production)" },
			LINK,
			CHAT,
		)
		assert.strictEqual(labelled.group, "checkout (production)")
		// A notification queued without a label shows no group rather than the id.
		assert.strictEqual(buildTemplateContext(keyedById, LINK, CHAT).group, "all")

		// renders the severity code as a word in a custom template
		const context = buildTemplateContext(anomalyContext, LINK, CHAT)
		assert.strictEqual(context.observed, "Critical")
		assert.strictEqual(context.threshold, "Critical")
		assert.strictEqual(
			buildTemplateContext({ ...anomalyContext, value: 1 }, LINK, CHAT).observed,
			"Warning",
		)

		// says the anomaly ended on resolve
		const resolved = {
			...anomalyContext,
			eventType: "resolve" as const,
			value: 0,
			detail: "The anomaly ended",
		}
		assert.strictEqual(formatAlertHeadline(resolved), "Anomaly detection: anomaly resolved")
		assert.strictEqual(
			buildSummaryLine(resolved, (value) => value),
			"The anomaly ended.",
		)
	})
})

describe("a template that sets only a title", () => {
	it("still says a resolved alert is over and that an empty window had no data", () => {
		const titled = { ...baseContext, template: { title: "Payments: {{ rule.name }}" } }
		const bodyOf = (context: TemplateRenderContext) =>
			Str.split("\n")(renderTitleBody(context, "discord", LINK, CHAT)?.body ?? "")
		assert.deepStrictEqual(bodyOf(titled), [
			"Error Rate is *8%* (> 5%) over the last 5m.",
			"*Severity:* critical · *Group:* all",
		])
		assert.deepStrictEqual(bodyOf({ ...titled, eventType: "resolve", value: 0.01 }), [
			"*Error Rate* is back within its threshold (> 5%) — now *1%*.",
			"*Severity:* critical · *Group:* all",
		])
		assert.deepStrictEqual(bodyOf({ ...titled, value: null }), [
			"*Error Rate* has no data over the last 5m (alert threshold > 5%).",
			"*Severity:* critical · *Group:* all",
		])
	})
})

describe("notices that measured nothing", () => {
	it("shows an escalated issue's own sentence, not a missing error rate", () => {
		const detail = "High severity in checkout-api: upstream timed out"
		const notice = { ...baseContext, value: null, windowMinutes: 0, detail }
		assert.deepStrictEqual(
			[
				buildSummaryLine(notice, (value) => value),
				formatObservedSummary(notice),
				formatRuleWindow(notice),
			],
			[detail, detail, "n/a"],
		)
	})
})

describe("audit detection notifications", () => {
	const auditContext: TemplateRenderContext = {
		...baseContext,
		ruleName: "Members added",
		signalType: "audit",
		signalDisplay: resolveSignalDisplay({ signalType: "audit" }),
		comparator: "gte",
		threshold: 3,
		value: 4,
		sampleCount: 4,
		windowMinutes: 10,
		detail: "4 matching audit events in the last 10 minutes",
	}

	it("says how many events matched and over which window", () => {
		assert.deepStrictEqual(
			[buildSummaryLine(auditContext, (value) => value), formatObservedSummary(auditContext)],
			[
				"4 matching audit events in the last 10 minutes",
				"4 matching audit events in the last 10 minutes",
			],
		)

		// names the signal Audit log and reads the count as a whole number
		const context = buildTemplateContext(auditContext, LINK, CHAT)
		assert.strictEqual(context["signal.label"], "Audit log")
		assert.strictEqual(context.observed, "4")
		assert.strictEqual(context.threshold, "3")

		// A test send observed nothing, so it describes the condition instead of a count.
		// a test notification describes the condition
		const line = buildSummaryLine({ ...auditContext, eventType: "test" }, (value) => value)
		assert.include(line, "Live alerts fire when Audit log is")
		assert.notInclude(line, "matching audit events")
	})
})

describe("buildDiscordEmbedsFromTemplate", () => {
	it("maps title/body to the embed and color-codes by severity", () => {
		const embed = Option.getOrThrow(Arr.head(buildDiscordEmbedsFromTemplate("T", "B", baseContext, LINK)))
		assert.strictEqual(embed.title, "T")
		assert.strictEqual(embed.description, "B")
		assert.strictEqual(embed.url, LINK)
		// critical (non-resolve) → red
		assert.strictEqual(embed.color, 0xe01e5a)
	})
})

describe("dispatchDelivery", () => {
	const destinationRow: AlertDestinationRow = {
		id: DESTINATION_ID,
		orgId: Schema.decodeSync(OrgId)("org_1"),
		name: "PagerDuty",
		type: "pagerduty",
		enabled: true,
		configJson: {},
		secretCiphertext: "",
		secretIv: "",
		secretTag: "",
		lastTestedAt: null,
		lastTestError: null,
		consecutiveFailures: 0,
		lastFailureAt: null,
		disabledAt: null,
		disabledReason: null,
		createdAt: 0,
		updatedAt: 0,
		createdBy: "user_1",
		updatedBy: "user_1",
	}

	const pagerdutyContext: DispatchContext = {
		deliveryKey: "org_1:dest_1:test",
		destination: destinationRow,
		publicConfig: { summary: "Test alert", channelLabel: null },
		secretConfig: { type: "pagerduty", integrationKey: "not-a-valid-routing-key" },
		ruleId: "rule_1",
		ruleName: "Test alert",
		groupKey: null,
		signalType: "throughput",
		severity: "warning",
		comparator: "lt",
		threshold: 1,
		thresholdUpper: null,
		eventType: "test",
		incidentId: null,
		incidentStatus: "resolved",
		dedupeKey: "org_1:dest_1:test",
		windowMinutes: 5,
		value: 0,
		sampleCount: 0,
		template: null,
		sentAtMs: Date.parse("2026-06-02T00:00:00.000Z"),
	}

	it.effect("includes the provider's response body in the delivery error", () =>
		Effect.gen(function* () {
			{
				const body =
					'{"status":"invalid event","message":"Event object is invalid","errors":["routing_key is invalid"]}'
				const fetchFn: typeof fetch = async () => new Response(body, { status: 400 })

				const error = yield* Effect.flip(
					dispatchDelivery(pagerdutyContext, "{}", fetchFn, 5_000, LINK, CHAT, noEmailDeps),
				)

				// A 400 is the provider refusing this payload — retrying re-sends the
				// same rejected request, so it classifies as terminal.
				assert.instanceOf(error, AlertDeliveryRejectedError)
				assert.isFalse(error.error.retryable)
				assert.strictEqual(error.destinationType, "pagerduty")
				assert.strictEqual(error.providerStatus, 400)
				assert.include(error.message, "PagerDuty delivery failed with 400")
				// The PagerDuty rejection reason is now surfaced instead of swallowed.
				assert.include(error.message, "routing_key is invalid")
			}
			{
				// classifies SSRF/URL validation rejections as terminal AlertDeliveryRejectedError
				const webhookContext: DispatchContext = {
					...pagerdutyContext,
					destination: {
						...pagerdutyContext.destination,
						type: "webhook",
						name: "Private webhook",
					},
					secretConfig: {
						type: "webhook",
						url: "http://127.0.0.1/internal",
						signingSecret: null,
					},
				}
				let called = false
				const fetchFn: typeof fetch = async () => {
					called = true
					return new Response("ok", { status: 200 })
				}

				const error = yield* Effect.flip(
					dispatchDelivery(webhookContext, "{}", fetchFn, 5_000, LINK, CHAT, noEmailDeps),
				)

				assert.isFalse(called)
				assert.instanceOf(error, AlertDeliveryRejectedError)
				assert.isFalse(error.error.retryable)
				assert.strictEqual(error.destinationType, "webhook")
			}
			{
				// follows cross-origin 307/308 redirects on guarded webhooks while stripping x-maple-signature and preserving POST body
				const webhookContext: DispatchContext = {
					...pagerdutyContext,
					destination: {
						...pagerdutyContext.destination,
						type: "webhook",
						name: "Redirecting webhook",
					},
					secretConfig: {
						type: "webhook",
						url: "http://hooks.example.com/alert",
						signingSecret: "whsec_test_secret",
					},
				}
				const hops: Array<{
					readonly url: string
					readonly method: string
					readonly body: string | null
					readonly headers: Headers
				}> = []
				const fetchFn: typeof fetch = async (input, init) => {
					const req = input instanceof Request ? input : new Request(input, init)
					const body = req.body ? await req.text() : null
					hops.push({
						url: req.url,
						method: req.method,
						body: body && body.length > 0 ? body : null,
						headers: req.headers,
					})
					if (hops.length === 1) {
						return new Response(null, {
							status: 308,
							headers: { location: "https://www.hooks.example.com/alert" },
						})
					}
					return new Response("ok", { status: 200 })
				}

				const result = yield* dispatchDelivery(
					webhookContext,
					JSON.stringify({ eventType: "test" }),
					fetchFn,
					5_000,
					LINK,
					CHAT,
					noEmailDeps,
				)

				assert.strictEqual(result.responseCode, 200)
				assert.lengthOf(hops, 2)
				assert.strictEqual(hops[0]?.url, "http://hooks.example.com/alert")
				assert.strictEqual(hops[0]?.method, "POST")
				assert.isNotNull(hops[0]?.body)
				assert.isNotNull(hops[0]?.headers.get("x-maple-signature"))
				assert.strictEqual(hops[1]?.url, "https://www.hooks.example.com/alert")
				assert.strictEqual(hops[1]?.method, "POST")
				assert.strictEqual(hops[1]?.body, hops[0]?.body)
				assert.strictEqual(hops[1]?.headers.get("content-type"), "application/json")
				// Never forward the HMAC signature across origins.
				assert.isNull(hops[1]?.headers.get("x-maple-signature"))
			}
		}),
	)

	it.effect(
		"refuses 301/302/303 method downgrades and private-host 307 redirects on guarded webhook POSTs",
		() =>
			Effect.gen(function* () {
				const webhookContext: DispatchContext = {
					...pagerdutyContext,
					destination: {
						...pagerdutyContext.destination,
						type: "webhook",
						name: "Redirecting webhook",
					},
					secretConfig: {
						type: "webhook",
						url: "https://hooks.example.com/alert",
						signingSecret: "whsec_test_secret",
					},
				}
				for (const status of [301, 302, 303]) {
					let calls = 0
					const fetchFn: typeof fetch = async () => {
						calls += 1
						return new Response(null, {
							status,
							headers: { location: "https://hooks.example.com/sink" },
						})
					}
					const error = yield* Effect.flip(
						dispatchDelivery(
							webhookContext,
							JSON.stringify({ eventType: "test" }),
							fetchFn,
							5_000,
							LINK,
							CHAT,
							noEmailDeps,
						),
					)
					assert.instanceOf(error, AlertDeliveryRejectedError)
					assert.isFalse(error.error.retryable)
					assert.include(error.message, `Refused redirect (${status})`)
					assert.strictEqual(calls, 1)
				}

				// SSRF validation still applies to 307/308 redirect targets.
				let ssrfCalls = 0
				const ssrfFetch: typeof fetch = async () => {
					ssrfCalls += 1
					return new Response(null, {
						status: 307,
						headers: { location: "http://127.0.0.1/internal" },
					})
				}
				const ssrfError = yield* Effect.flip(
					dispatchDelivery(
						webhookContext,
						JSON.stringify({ eventType: "test" }),
						ssrfFetch,
						5_000,
						LINK,
						CHAT,
						noEmailDeps,
					),
				)
				assert.instanceOf(ssrfError, AlertDeliveryRejectedError)
				assert.isFalse(ssrfError.error.retryable)
				assert.strictEqual(ssrfCalls, 1)

				// calls an unguarded transport's fetch as a bare function
				// Regression: the unguarded transports once called `runtime.fetchFn(...)`,
				// a method call that hands workerd's global `fetch` a `this` of the
				// runtime object: "Illegal invocation", every such delivery dead.
				// A `function` (not an arrow) is what makes `this` observable here.
				let called = false
				let receiver: typeof globalThis | undefined
				const fetchFn: typeof fetch = function (this: typeof globalThis | undefined) {
					called = true
					// oxlint-disable-next-line typescript/no-this-alias -- the receiver is what this test observes
					receiver = this
					return Promise.resolve(new Response("{}", { status: 202 }))
				}

				yield* dispatchDelivery(pagerdutyContext, "{}", fetchFn, 5_000, LINK, CHAT, noEmailDeps)

				assert.isTrue(called)
				assert.isUndefined(receiver)
			}),
	)

	it.effect("a hung fetch times out via the Clock and fails typed", () =>
		Effect.gen(function* () {
			// Never settles — only the Clock-driven timeoutOrElse can end this.
			const fetchFn: typeof fetch = () => new Promise<Response>(() => {})

			const fiber = yield* Effect.forkChild(
				Effect.flip(
					dispatchDelivery(pagerdutyContext, "{}", fetchFn, 5_000, LINK, CHAT, noEmailDeps),
				),
				{ startImmediately: true },
			)
			yield* TestClock.adjust("6 seconds")
			const error = yield* Fiber.join(fiber)

			assert.instanceOf(error, AlertDeliveryError)
			assert.strictEqual(error.destinationType, "pagerduty")
			assert.include(error.message, "timed out after 5000ms")
		}),
	)

	it.effect("the delivery timeout aborts the underlying request", () =>
		Effect.gen(function* () {
			// A timeout that leaves the POST running is a duplicate page in waiting:
			// the queue retries while the "timed-out" request still delivers.
			let sawSignal = false
			let aborted = false
			const fetchFn: typeof fetch = (_input, init) =>
				new Promise<Response>((_resolve, reject) => {
					sawSignal = init?.signal != null
					init?.signal?.addEventListener("abort", () => {
						aborted = true
						reject(new DOMException("The operation was aborted", "AbortError"))
					})
				})

			const fiber = yield* Effect.forkChild(
				Effect.flip(
					dispatchDelivery(pagerdutyContext, "{}", fetchFn, 5_000, LINK, CHAT, noEmailDeps),
				),
				{ startImmediately: true },
			)
			yield* TestClock.adjust("6 seconds")
			const error = yield* Fiber.join(fiber)

			assert.instanceOf(error, AlertDeliveryError)
			assert.include(error.message, "timed out")
			assert.isTrue(sawSignal)
			assert.isTrue(aborted)
		}),
	)

	it.effect("webhook: the abort signal survives the SSRF-guarded fetch path", () =>
		Effect.gen(function* () {
			const webhookContext: DispatchContext = {
				...pagerdutyContext,
				destination: { ...destinationRow, name: "Webhook", type: "webhook" },
				publicConfig: { summary: "POST hooks.example.test", channelLabel: null },
				secretConfig: {
					type: "webhook",
					url: "https://hooks.example.test/maple",
					signingSecret: null,
				},
			}
			let aborted = false
			const fetchFn: typeof fetch = (_input, init) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => {
						aborted = true
						reject(new DOMException("The operation was aborted", "AbortError"))
					})
				})

			const fiber = yield* Effect.forkChild(
				Effect.flip(dispatchDelivery(webhookContext, "{}", fetchFn, 5_000, LINK, CHAT, noEmailDeps)),
				{ startImmediately: true },
			)
			yield* TestClock.adjust("6 seconds")
			const error = yield* Fiber.join(fiber)

			assert.instanceOf(error, AlertDeliveryError)
			assert.include(error.message, "timed out")
			assert.isTrue(aborted)
		}),
	)

	it.effect("webhook: reads only a bounded prefix of an endless error body", () =>
		Effect.gen(function* () {
			const webhookContext: DispatchContext = {
				...pagerdutyContext,
				destination: { ...destinationRow, name: "Webhook", type: "webhook" },
				publicConfig: { summary: "POST hooks.example.test", channelLabel: null },
				secretConfig: {
					type: "webhook",
					url: "https://hooks.example.test/maple",
					signingSecret: null,
				},
			}
			const pulled = { count: 0 }
			const chunk = new TextEncoder().encode(Str.repeat(200)("boom "))
			const fetchFn: typeof fetch = async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						pull: (controller) => {
							pulled.count++
							controller.enqueue(chunk)
						},
					}),
					{ status: 500 },
				)

			const error = yield* Effect.flip(
				dispatchDelivery(webhookContext, "{}", fetchFn, 5_000, LINK, CHAT, noEmailDeps),
			)
			assert.include(error.message, "delivery failed with 500: boom boom")
			assert.isBelow(pulled.count, 100)
		}),
	)

	const failingFetch: typeof fetch = async () => {
		throw new Error("fetch must not be called for email dispatch")
	}

	const emailContext: DispatchContext = {
		...pagerdutyContext,
		destination: { ...destinationRow, name: "Email", type: "email" },
		secretConfig: {
			type: "email",
			members: [
				{ userId: "user_ops", email: "ops@acme.test", name: "Ops" },
				{ userId: "user_oncall", email: "oncall@acme.test", name: null },
			],
		},
	}

	it.effect("email: sends one email per recipient with the built-in format", () =>
		Effect.gen(function* () {
			{
				const sent: Array<{ to: string; subject: string; html: string }> = []
				const deps: EffectTransportDeps = {
					postChatAlert: failingChatPost,
					linear: unusedLinear,
					sendEmail: (to, subject, html) =>
						Effect.sync(() => {
							sent.push({ to, subject, html })
						}),
				}

				const result = yield* dispatchDelivery(
					emailContext,
					"{}",
					failingFetch,
					5_000,
					LINK,
					CHAT,
					deps,
				)

				assert.deepStrictEqual(
					Arr.map(sent, (s) => s.to),
					["ops@acme.test", "oncall@acme.test"],
				)
				assert.include(Option.getOrThrow(Arr.head(sent)).subject, "Test alert")
				assert.include(Option.getOrThrow(Arr.head(sent)).subject, "Test")
				assert.include(Option.getOrThrow(Arr.head(sent)).html, "Test alert")
				assert.include(Option.getOrThrow(Arr.head(sent)).html, LINK)
				assert.notInclude(Option.getOrThrow(Arr.head(sent)).html, CHAT)
				assert.strictEqual(result.providerMessage, "Emailed 2 members")
				assert.strictEqual(result.responseCode, null)
			}
			{
				// email: surfaces a send failure as an email delivery error
				const deps: EffectTransportDeps = {
					postChatAlert: failingChatPost,
					linear: unusedLinear,
					sendEmail: () =>
						Effect.fail(
							new AlertDeliveryError({
								message: "Email not configured: EMAIL binding is missing",
								destinationType: "email",
							}),
						),
				}

				const error = yield* Effect.flip(
					dispatchDelivery(emailContext, "{}", failingFetch, 5_000, LINK, CHAT, deps),
				)

				assert.instanceOf(error, AlertDeliveryError)
				assert.strictEqual(error.destinationType, "email")
				assert.include(error.message, "EMAIL binding is missing")
			}
			{
				// email: succeeds with annotation when only some members fail
				const sent: string[] = []
				const deps: EffectTransportDeps = {
					postChatAlert: failingChatPost,
					linear: unusedLinear,
					sendEmail: (to) =>
						to === "oncall@acme.test"
							? Effect.fail(
									new AlertDeliveryError({
										message: "mailbox unavailable",
										destinationType: "email",
									}),
								)
							: Effect.sync(() => {
									sent.push(to)
								}),
				}

				const result = yield* dispatchDelivery(
					emailContext,
					"{}",
					failingFetch,
					5_000,
					LINK,
					CHAT,
					deps,
				)

				assert.deepStrictEqual(sent, ["ops@acme.test"])
				assert.include(result.providerMessage, "Emailed 1 of 2 members")
				assert.include(result.providerMessage, "oncall@acme.test")
				assert.include(result.providerMessage, "mailbox unavailable")
			}
			{
				// email: fails with the first member error when every member fails
				const deps: EffectTransportDeps = {
					postChatAlert: failingChatPost,
					linear: unusedLinear,
					sendEmail: () =>
						Effect.fail(
							new AlertDeliveryError({
								message: "Cloudflare Email send timed out after 15s",
								destinationType: "email",
							}),
						),
				}

				const error = yield* Effect.flip(
					dispatchDelivery(emailContext, "{}", failingFetch, 5_000, LINK, CHAT, deps),
				)

				assert.instanceOf(error, AlertDeliveryError)
				assert.include(error.message, "failed for all 2 members")
				// The verbatim member error must survive aggregation so retryability
				// classification (timeout detection) keeps working upstream.
				assert.include(error.message, "timed out")
			}
			{
				// email: fails non-retryable when every member is permanently rejected (suppressed recipient)
				const deps: EffectTransportDeps = {
					postChatAlert: failingChatPost,
					linear: unusedLinear,
					sendEmail: () =>
						Effect.fail(
							new AlertDeliveryRejectedError({
								message:
									"Cloudflare Email send failed: Cannot send emails to this recipient. This email address has been suppressed due to repeated bounces",
								destinationType: "email",
							}),
						),
				}

				const error = yield* Effect.flip(
					dispatchDelivery(emailContext, "{}", failingFetch, 5_000, LINK, CHAT, deps),
				)

				assert.instanceOf(error, AlertDeliveryRejectedError)
				assert.strictEqual(error.error.retryable, false)
				assert.include(error.message, "suppressed due to repeated bounces")
			}
		}),
	)

	const assertValidTelegramHtml = (html: string) => {
		assert.isAtMost(html.length, 4096)
		// Strip valid entities and assert no dangling/truncated `&...` remains before EOF or whitespace.
		const withoutEntities = Str.replace(/&(?:amp|lt|gt|quot|#[0-9]+|#x[0-9a-fA-F]+);/g, "")(html)
		assert.notInclude(withoutEntities, "&")

		// Walk tags and verify every `<` starts a well-formed tag and all open tags balance in LIFO order.
		const stack: Array<string> = []
		let i = 0
		while (i < html.length) {
			const rest = Str.slice(i)(html)
			const relLt = Str.indexOf("<")(rest)
			if (Option.isNone(relLt)) break
			const lt = i + relLt.value
			const relGt = Str.indexOf(">")(Str.slice(lt)(html))
			assert.isTrue(Option.isSome(relGt), `unclosed '<' at offset ${lt}`)
			if (Option.isNone(relGt)) break
			const gt = lt + relGt.value
			const tag = Str.slice(lt, gt + 1)(html)
			const closeMatch = /^<\/([a-z][a-z0-9-]*)>$/i.exec(tag)
			if (closeMatch !== null) {
				const expected = stack.pop()
				assert.strictEqual(
					expected,
					Str.toLowerCase(closeMatch[1] ?? ""),
					`mismatched closing tag ${tag}`,
				)
			} else {
				const openMatch = /^<([a-z][a-z0-9-]*)(?:\s[^<>]*)?>$/i.exec(tag)
				assert.isNotNull(openMatch, `malformed tag ${tag}`)
				stack.push(Str.toLowerCase(openMatch?.[1] ?? ""))
			}
			i = gt + 1
		}
		assert.deepStrictEqual(stack, [], "unclosed Telegram HTML tags remain")
	}

	it("telegram: budgets raw components and never slices mid-tag or mid-entity past 4,096 chars", () => {
		const longRule = `Service <api> & ${Str.repeat(600)("x")}`
		const longGroup = `svc-${Str.repeat(150)("a&b<c>")}`
		const longDetail = `Error <boom> & ${Str.repeat(500)("token>5% & ")}`
		const telegramContext: DispatchContext = {
			...pagerdutyContext,
			signalType: "uptime",
			ruleName: longRule,
			groupKey: longGroup,
			detail: longDetail,
			incidentId: "inc_telegram_long_1",
			sentAtMs: Date.parse("2026-08-11T12:00:00.000Z"),
		}

		const built = buildTelegramText(telegramContext)
		assertValidTelegramHtml(built)
		assert.include(built, "Incident <code>inc_telegram_long_1</code>")
		assert.include(built, "<b>Severity</b>")

		const longMarkdownBody = Arr.join(
			Array.from(
				{ length: 220 },
				(_, idx) => `**item & <${idx}>** [runbook](https://example.com/runbook/${idx})`,
			),
			"\n",
		)
		const templated = buildTelegramTextFromTemplate(
			`Alert <critical> & ${Str.repeat(600)("T")}`,
			longMarkdownBody,
			{
				incidentId: "inc_telegram_tpl_1",
				sentAtMs: Date.parse("2026-08-11T12:00:00.000Z"),
				sparkline: "▁▂▃▄▅▆▇█",
			},
		)
		assertValidTelegramHtml(templated)
		assert.include(templated, "Incident <code>inc_telegram_tpl_1</code>")
		assert.include(templated, "<code>▁▂▃▄▅▆▇█</code>")
	})

	it("a throughput rule reads as requests in its window, never as a rate", () => {
		const display = resolveSignalDisplay({ signalType: "throughput" })
		assert.strictEqual(formatSignalMetric(1200, display), "1,200")
	})

	it("truncate: never leaves half an emoji at the cut", () => {
		assert.strictEqual(truncate("ab🔥cd", 4), "ab…")
		assert.strictEqual(truncate("ab🔥cd", 5), "ab🔥…")
		assert.strictEqual(truncate("ab🔥", 4), "ab🔥")
		assert.strictEqual(truncate("abc", 0), "")
	})

	it("truncateTelegramHtml: keeps tags balanced and entities intact across adversarial cut boundaries", () => {
		const samples = [
			`<b>${Str.repeat(20)("a")}&amp;${Str.repeat(20)("b")}</b>`,
			`prefix <a href="https://example.com/path?a=1&amp;b=2"><b>nested &lt;link&gt;</b></a> suffix`,
			`${Str.repeat(25)("🔥")}<code>&gt;&lt;&amp;</code>`,
		]
		for (const sample of samples) {
			for (let max = 1; max <= sample.length + 2; max += 1) {
				const out = truncateTelegramHtml(sample, max)
				assert.isAtMost(out.length, max)
				assertValidTelegramHtml(out)
			}
		}
	})
})

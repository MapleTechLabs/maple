import * as Policy from "@maple/domain/policy"
import { assert, describe, it } from "@effect/vitest"
import { BillingCustomerResolver } from "@maple/backend-core/billing/BillingCustomerResolver"
import { BillingOrgService } from "@maple/backend-core/billing/BillingOrgService"
import { PrReviewAnalyticsService } from "@maple/backend-pr-review/PrReviewAnalyticsService"
import { DateTime, ConfigProvider, Context, Effect, Layer, Schema, Array as Arr, Option } from "effect"
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import {
	EdgeCacheService,
	type EdgeCacheBackend,
	makeEdgeCacheService,
	makeMemoryBackend,
} from "@maple/cache"
import { Env } from "@maple/backend-platform/Env"
import {
	CUSTOMER_CACHE_BUCKET,
	CUSTOMER_CACHE_TTL_SECONDS,
	CUSTOMER_CACHE_LAPSED_TTL_SECONDS,
	CUSTOMER_CACHE_TRIAL_TTL_SECONDS,
	CUSTOMER_CACHE_UNSETTLED_TTL_SECONDS,
	readCustomerCached,
	resolveAttachConflict,
	responseHasActivePlan,
	responseHasPlanHistory,
	summariseSubscriptions,
} from "@maple/backend-core/billing/autumn-client"
import { AutumnClient, type AutumnResult } from "@maple/backend-core/billing/autumn-http"
import { OrganizationService } from "@maple/backend-core/org/OrganizationService"
import { AuthService } from "@maple/backend-core/auth/AuthService"
import {
	BillingApiGroup,
	BillingConflictError,
	BillingCustomerId,
	DailySpendResponse,
	DailyVolume,
	BillingManagedByBillingOrgError,
	OrgId,
	BillingCustomer,
	CurrentTenant,
	ApiSchemaErrors,
	ApiUnexpectedErrors,
	UpdateBillingControlsRequest,
	UpdateBillingSpendLimit,
	UpdateBillingUsageAlert,
} from "@maple/domain/http"
import { DailySpendService } from "@maple/backend-core/billing/DailySpendService"
import { ProductEventsService } from "@maple/backend-core/product-events/ProductEventsService"
import { StripeClient, type StripeClientApi } from "@maple/backend-core/billing/stripe-http"
import { decodeInvoices, HttpBillingLive, resolveCycleWindow, sumDailySpend } from "./billing.http"
import { ApiErrorBoundaryLive } from "@maple/backend-platform/http/error-boundary"

const ORG = "org_test_123"
/** The org as the Autumn customer it bills to: itself, unlinked. */
const CUSTOMER = BillingCustomerId.make(ORG)

const makeCache = () => makeEdgeCacheService(makeMemoryBackend())

// Wrap the real memory backend so caching/expiry still works, but record the
// TTL handed to each `put` — lets us assert the content-dependent TTL policy.
const makeRecordingBackend = () => {
	const inner = makeMemoryBackend()
	const puts: number[] = []
	const backend: EdgeCacheBackend = {
		name: inner.name,
		get: inner.get,
		put: (bucket, hash, value, ttlSeconds, nowMs) => {
			puts.push(ttlSeconds)
			return inner.put(bucket, hash, value, ttlSeconds, nowMs)
		},
		delete: inner.delete,
	}
	return { cache: makeEdgeCacheService(backend), puts }
}

const activePlanResponse = {
	id: ORG,
	subscriptions: [{ planId: "startup", status: "active", trialEndsAt: 9_999_999_999_000, addOn: false }],
}
const noPlanResponse = { id: ORG, subscriptions: [] }
const lapsedPlanResponse = {
	id: ORG,
	subscriptions: [{ planId: "startup", status: "expired", addOn: false }],
}

// `AutumnClient` reads its credentials from `Env` and captures the HttpClient at
// layer build; the fetch stub is provided as the `FetchHttpClient.Fetch`
// reference (order-independent — swapping `globalThis.fetch` races the
// reference's memoized default).
const autumnClientLayer = AutumnClient.layer.pipe(
	Layer.provide(
		Env.layer.pipe(
			Layer.provideMerge(
				ConfigProvider.layer(
					ConfigProvider.fromUnknown({
						TINYBIRD_HOST: "https://api.tinybird.co",
						TINYBIRD_TOKEN: "test-token",
						MAPLE_AUTH_MODE: "self_hosted",
						MAPLE_ROOT_PASSWORD: "test-root-password",
						MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
						MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
						AUTUMN_SECRET_KEY: "am_sk_test",
						AUTUMN_API_URL: "https://api.useautumn.com/",
					}),
				),
			),
		),
	),
)

describe("AutumnClient.updateCustomerBillingControls", () => {
	it("uses Autumn's canonical customer update route and v2.3 wire shape", async () => {
		let request: { readonly url: string; readonly init?: RequestInit } | undefined
		const fetch = (async (input, init) => {
			request = {
				url: new Request(input).url,
				...Option.match(Option.fromUndefinedOr(init), {
					onNone: () => undefined,
					onSome: (init) => ({ init }),
				}),
			}
			return new Response(JSON.stringify({ id: ORG }), { status: 200 })
		}) as typeof globalThis.fetch

		const result = await Effect.runPromise(
			Effect.gen(function* () {
				const autumn = yield* AutumnClient
				return yield* autumn
					.updateCustomerBillingControls(
						CUSTOMER,
						new UpdateBillingControlsRequest({
							spendLimits: [
								new UpdateBillingSpendLimit({
									featureId: "logs",
									enabled: true,
									limitType: "absolute",
									overageLimit: 250,
								}),
								new UpdateBillingSpendLimit({
									featureId: "traces",
									enabled: false,
								}),
							],
							usageAlerts: [
								new UpdateBillingUsageAlert({
									featureId: "logs",
									enabled: true,
									threshold: 80,
									thresholdType: "usage_percentage",
									name: "Maple billing warning",
								}),
							],
						}),
					)
					.pipe(Effect.provideService(FetchHttpClient.Fetch, fetch))
			}).pipe(Effect.provide(autumnClientLayer)),
		)

		assert.strictEqual(result.statusCode, 200)
		// The configured AUTUMN_API_URL carries a trailing slash — it must not
		// survive into the path.
		assert.strictEqual(request?.url, "https://api.useautumn.com/v1/customers.update")
		assert.strictEqual(request?.init?.method, "POST")
		const headers = new Headers(request?.init?.headers)
		assert.strictEqual(headers.get("authorization"), "Bearer am_sk_test")
		assert.strictEqual(headers.get("content-type"), "application/json")
		assert.strictEqual(headers.get("x-api-version"), "2.3.0")
		const requestBody = await new Response(request?.init?.body).text()
		assert.deepStrictEqual(JSON.parse(requestBody), {
			customer_id: ORG,
			billing_controls: {
				spend_limits: [
					{
						feature_id: "logs",
						enabled: true,
						limit_type: "absolute",
						overage_limit: 250,
					},
					{
						feature_id: "traces",
						enabled: false,
					},
				],
				usage_alerts: [
					{
						feature_id: "logs",
						enabled: true,
						threshold: 80,
						threshold_type: "usage_percentage",
						name: "Maple billing warning",
					},
				],
			},
		})
	})

	// The provider replaces any list it is sent, so an omitted list must stay off
	// the wire: `usage_alerts: []` would wipe the org's existing alerts.
	it("omits usage_alerts from the body when the caller doesn't send them", async () => {
		let body: string | undefined
		const fetch = (async (_input, init) => {
			body = await new Response(init?.body).text()
			return new Response(JSON.stringify({ id: ORG }), { status: 200 })
		}) as typeof globalThis.fetch

		await Effect.runPromise(
			Effect.gen(function* () {
				const autumn = yield* AutumnClient
				return yield* autumn
					.updateCustomerBillingControls(CUSTOMER, {
						spendLimits: [
							{ featureId: "logs", enabled: true, limitType: "absolute", overageLimit: 250 },
						],
					})
					.pipe(Effect.provideService(FetchHttpClient.Fetch, fetch))
			}).pipe(Effect.provide(autumnClientLayer)),
		)

		assert.deepStrictEqual(JSON.parse(body ?? "{}").billing_controls, {
			spend_limits: [{ feature_id: "logs", enabled: true, limit_type: "absolute", overage_limit: 250 }],
		})
	})
})

describe("AutumnClient.updateCustomerIdentity", () => {
	it("sends only the given identity fields through customers.update", async () => {
		let request: { readonly url: string; readonly body: string } | undefined
		const fetch = (async (input, init) => {
			request = { url: new Request(input).url, body: await new Response(init?.body).text() }
			return new Response(JSON.stringify({ id: ORG }), { status: 200 })
		}) as typeof globalThis.fetch

		await Effect.runPromise(
			Effect.gen(function* () {
				const autumn = yield* AutumnClient
				return yield* autumn
					.updateCustomerIdentity(CUSTOMER, { name: "Acme Inc" })
					.pipe(Effect.provideService(FetchHttpClient.Fetch, fetch))
			}).pipe(Effect.provide(autumnClientLayer)),
		)

		assert.strictEqual(request?.url, "https://api.useautumn.com/v1/customers.update")
		assert.deepStrictEqual(JSON.parse(request?.body ?? "{}"), { customer_id: ORG, name: "Acme Inc" })
	})
})

// The one Autumn call a cached read makes, answered by `run`.
const autumnOf = (run: Effect.Effect<AutumnResult>) => ({ getOrCreateCustomer: () => run })

it.effect("readCustomerCached", () =>
	Effect.gen(function* () {
		{
			// caches a 200 response: 2nd call hits the cache, upstream runs once
			const cache = makeCache()
			let calls = 0
			const run = Effect.sync(() => {
				calls += 1
				return { statusCode: 200, response: { customer: ORG, calls } }
			})

			const first = yield* readCustomerCached(cache, autumnOf(run), CUSTOMER)
			const second = yield* readCustomerCached(cache, autumnOf(run), CUSTOMER)

			assert.strictEqual(calls, 1)
			assert.isFalse(first.hit)
			assert.isTrue(second.hit)
			assert.deepStrictEqual(second.result.response, { customer: ORG, calls: 1 })
		}
		{
			// does NOT cache a non-200 response — recomputes on every call
			const cache = makeCache()
			let calls = 0
			const run = Effect.sync(() => {
				calls += 1
				return { statusCode: 500, response: { error: "boom" } }
			})

			const first = yield* readCustomerCached(cache, autumnOf(run), CUSTOMER)
			const second = yield* readCustomerCached(cache, autumnOf(run), CUSTOMER)

			assert.strictEqual(calls, 2)
			assert.isFalse(first.hit)
			assert.isFalse(second.hit)
			assert.strictEqual(first.result.statusCode, 500)
		}
		{
			// recomputes after the org entry is invalidated
			const cache = makeCache()
			let calls = 0
			const run = Effect.sync(() => {
				calls += 1
				return { statusCode: 200, response: { calls } }
			})

			yield* readCustomerCached(cache, autumnOf(run), CUSTOMER)
			yield* readCustomerCached(cache, autumnOf(run), CUSTOMER) // served from cache
			yield* cache.invalidate({ bucket: CUSTOMER_CACHE_BUCKET, key: ORG })
			const after = yield* readCustomerCached(cache, autumnOf(run), CUSTOMER)

			assert.strictEqual(calls, 2)
			assert.isFalse(after.hit)
			assert.deepStrictEqual(after.result.response, { calls: 2 })
		}
		{
			// scopes the cache per org — a different orgId is a separate entry
			const cache = makeCache()
			let calls = 0
			const run = Effect.sync(() => {
				calls += 1
				return { statusCode: 200, response: { calls } }
			})

			yield* readCustomerCached(cache, autumnOf(run), BillingCustomerId.make("org_a"))
			yield* readCustomerCached(cache, autumnOf(run), BillingCustomerId.make("org_b"))

			assert.strictEqual(calls, 2)
		}
		{
			// caches an active-plan customer for the full TTL
			const { cache, puts } = makeRecordingBackend()
			const run = Effect.succeed({ statusCode: 200, response: activePlanResponse })
			yield* readCustomerCached(cache, autumnOf(run), CUSTOMER)
			assert.deepStrictEqual(puts, [CUSTOMER_CACHE_TTL_SECONDS])
		}
		{
			// holds a running trial briefly: a checkout's sync must show within the wait after it
			const { cache, puts } = makeRecordingBackend()
			const run = Effect.succeed({
				statusCode: 200,
				response: { id: ORG, subscriptions: [{ planId: "trial", status: "active" }], balances: {} },
			})
			yield* readCustomerCached(cache, autumnOf(run), CUSTOMER)
			assert.deepStrictEqual(puts, [CUSTOMER_CACHE_TRIAL_TTL_SECONDS])
		}
		{
			// caches a never-subscribed customer for the short TTL — checkout is imminent
			const { cache, puts } = makeRecordingBackend()
			const run = Effect.succeed({ statusCode: 200, response: noPlanResponse })
			yield* readCustomerCached(cache, autumnOf(run), CUSTOMER)
			assert.deepStrictEqual(puts, [CUSTOMER_CACHE_UNSETTLED_TTL_SECONDS])
		}
		{
			// caches a lapsed customer for the middle TTL — durably planless, not mid-signup
			const { cache, puts } = makeRecordingBackend()
			const run = Effect.succeed({ statusCode: 200, response: lapsedPlanResponse })
			yield* readCustomerCached(cache, autumnOf(run), CUSTOMER)
			assert.deepStrictEqual(puts, [CUSTOMER_CACHE_LAPSED_TTL_SECONDS])
		}
		{
			// caches an ended no-card trial as lapsed: Autumn drops its row but keeps trials_used
			const { cache, puts } = makeRecordingBackend()
			// The payload Autumn returned for a sandbox customer once its 1-day trial ended.
			const run = Effect.succeed({
				statusCode: 200,
				response: { id: ORG, subscriptions: [], balances: {}, trialsUsed: [{ planId: "trial" }] },
			})
			yield* readCustomerCached(cache, autumnOf(run), CUSTOMER)
			assert.deepStrictEqual(puts, [CUSTOMER_CACHE_LAPSED_TTL_SECONDS])
		}
		{
			// asks Autumn for trials_used, an ended trial's only trace, on every cached read
			const requests: Array<{ customerId: string; expand: ReadonlyArray<string> }> = []
			const autumn = {
				getOrCreateCustomer: (customerId: string, options: { expand: ReadonlyArray<string> }) =>
					Effect.sync(() => {
						requests.push({ customerId, expand: options.expand })
						return { statusCode: 200, response: noPlanResponse }
					}),
			}
			yield* readCustomerCached(makeCache(), autumn, CUSTOMER)
			assert.deepStrictEqual(
				Arr.map(requests, (request) => request.customerId),
				[ORG],
			)
			assert.includeMembers(
				Arr.flatMap(requests, (request) => request.expand),
				["trials_used", "subscriptions.plan"],
			)
		}
		{
			// treats an error-shaped 200 (no subscriptions array) as unsettled → short TTL
			const { cache, puts } = makeRecordingBackend()
			const run = Effect.succeed({ statusCode: 200, response: { error: "autumn_api_error" } })
			yield* readCustomerCached(cache, autumnOf(run), CUSTOMER)
			assert.deepStrictEqual(puts, [CUSTOMER_CACHE_UNSETTLED_TTL_SECONDS])
		}
	}),
)

it.effect("decodeInvoices", () =>
	Effect.gen(function* () {
		// decodes the invoices array off an expanded customer response
		const decoded = yield* decodeInvoices({
			id: ORG,
			subscriptions: [],
			invoices: [
				{
					stripeId: "in_123",
					planIds: ["startup"],
					processorType: "stripe",
					status: "paid",
					total: 42.3,
					currency: "usd",
					createdAt: 1_750_000_000_000,
					hostedInvoiceUrl: "https://invoice.stripe.com/i/in_123",
				},
				// Draft invoice: no hosted URL yet; unknown status must not fail decoding.
				{
					stripeId: "in_456",
					planIds: [],
					status: "some_future_status",
					total: 0,
					currency: "usd",
					createdAt: 1_751_000_000_000,
					hostedInvoiceUrl: null,
				},
			],
		})
		assert.strictEqual(decoded.invoices.length, 2)
		assert.strictEqual(decoded.invoices[0]?.stripeId, "in_123")
		assert.strictEqual(decoded.invoices[0]?.total, 42.3)
		assert.strictEqual(decoded.invoices[1]?.status, "some_future_status")
		assert.isNull(decoded.invoices[1]?.hostedInvoiceUrl)

		// decodes an absent/null invoices key as an empty list
		const missing = yield* decodeInvoices({ id: ORG, subscriptions: [] })
		assert.deepStrictEqual([...missing.invoices], [])
		const nulled = yield* decodeInvoices({ id: ORG, invoices: null })
		assert.deepStrictEqual([...nulled.invoices], [])

		// fails with BillingUpstreamError on a malformed invoice entry
		const exit = yield* Effect.exit(decodeInvoices({ invoices: [{ status: "paid" }] }))
		assert.isTrue(exit._tag === "Failure")
	}),
)

describe("sumDailySpend", () => {
	const day = (date: string, logsGB: number, productEvents?: number, profilesGB?: number) =>
		new DailyVolume({
			date,
			logsGB,
			tracesGB: 1,
			metricsGB: 0,
			browserSessions: 2,
			...Option.match(Option.fromUndefinedOr(productEvents), {
				onNone: () => undefined,
				onSome: (productEvents) => ({ productEvents }),
			}),
			...Option.match(Option.fromUndefinedOr(profilesGB), {
				onNone: () => undefined,
				onSome: (profilesGB) => ({ profilesGB }),
			}),
		})
	const series = (days: ReadonlyArray<DailyVolume>) =>
		new DailySpendResponse({ cycleStart: 10, cycleEnd: 20, days })

	it("adds a billing org's members into its series, day by day", () => {
		const total = sumDailySpend(series([day("2026-10-01", 1, 3, 0.25), day("2026-10-02", 2)]), [
			series([day("2026-10-01", 0.5, undefined, 0.5), day("2026-10-02", 4, 1)]),
		])
		assert.deepStrictEqual(
			Arr.map(total.days, (d) => [
				d.date,
				d.logsGB,
				d.tracesGB,
				d.browserSessions,
				d.productEvents,
				d.profilesGB,
			]),
			[
				["2026-10-01", 1.5, 2, 4, 3, 0.75],
				["2026-10-02", 6, 2, 4, 1, 0],
			],
		)
		assert.strictEqual(total.cycleStart, 10)
		assert.strictEqual(total.cycleEnd, 20)
	})
})

describe("resolveCycleWindow", () => {
	const asCustomer = (subscriptions: ReadonlyArray<Record<string, unknown>>) =>
		Schema.decodeUnknownSync(BillingCustomer)({ id: ORG, subscriptions })

	const NOW = Date.UTC(2026, 6, 29, 12) // Jul 29, 2026

	it("uses the active subscription's period, not the calendar month", () => {
		{
			// An org that subscribed on the 12th is billed on its own anniversary; a
			// calendar-month chart would disagree with the invoice.
			const window = resolveCycleWindow(
				asCustomer([
					{
						planId: "startup",
						status: "active",
						currentPeriodStart: Date.UTC(2026, 6, 12),
						currentPeriodEnd: Date.UTC(2026, 7, 12),
					},
				]),
				NOW,
			)

			assert.strictEqual(window.startMs, Date.UTC(2026, 6, 12))
			// The full period, NOT clamped to now: the chart has to reach the day the
			// bill closes to show where the cycle is headed. `nowMs` rides along so the
			// warehouse read can clamp itself.
			assert.strictEqual(window.endMs, Date.UTC(2026, 7, 12))
			assert.strictEqual(window.nowMs, NOW)
		}
		{
			// falls back to the calendar month with no active subscription — there is still usage to show
			const window = resolveCycleWindow(asCustomer([]), NOW)

			assert.strictEqual(window.startMs, Date.UTC(2026, 6, 1))
			// Through the end of July, so a planless org still gets a full axis.
			assert.strictEqual(window.endMs, Date.UTC(2026, 7, 1) - 1)
		}
	})
})

it("responseHasActivePlan", () => {
	// is true for an active (trialing) base-plan subscription
	assert.isTrue(responseHasActivePlan(activePlanResponse))

	// is false with no subscriptions, an empty list, or a non-active status
	assert.isFalse(responseHasActivePlan(noPlanResponse))
	assert.isFalse(responseHasActivePlan({ id: ORG }))
	assert.isFalse(responseHasActivePlan({ subscriptions: [{ planId: "startup", status: "expired" }] }))
})

it("responseHasPlanHistory", () => {
	// separates a lapsed customer from one that never subscribed
	assert.isTrue(responseHasPlanHistory(lapsedPlanResponse))
	assert.isTrue(responseHasPlanHistory(activePlanResponse))
	assert.isFalse(responseHasPlanHistory(noPlanResponse))
	assert.isFalse(responseHasPlanHistory({ id: ORG }))

	// ignores add-on, auto-enabled and free rows — they never gated anything
	assert.isFalse(
		responseHasPlanHistory({ subscriptions: [{ planId: "byoc", status: "expired", addOn: true }] }),
	)
	assert.isFalse(responseHasPlanHistory({ subscriptions: [{ planId: "free", status: "expired" }] }))
})

it("summariseSubscriptions", () => {
	// describes every row Autumn returned, aligned by position
	// The whole point is diagnosing a wrongly-gated org from telemetry alone,
	// so an excluded row must still appear in the lists — knowing the row was
	// there and was discarded is the answer we go looking for.
	assert.deepStrictEqual(
		summariseSubscriptions({
			subscriptions: [
				{ planId: "startup", status: "expired" },
				{ planId: "byoc", status: "active", addOn: true },
				{ planId: "free", status: "active", autoEnable: true },
			],
		}),
		{
			"maple.billing.subscription_count": 3,
			"maple.billing.subscription_statuses": "expired,active,active",
			"maple.billing.subscription_plan_ids": "startup,byoc,free",
			"maple.billing.subscription_excluded": "-,addon,auto",
			"maple.billing.trials_used": "",
			"maple.billing.has_active_plan": false,
			"maple.billing.has_plan_history": true,
		},
	)

	// reports a never-subscribed customer as empty rather than throwing
	assert.deepStrictEqual(summariseSubscriptions(noPlanResponse), {
		"maple.billing.subscription_count": 0,
		"maple.billing.subscription_statuses": "",
		"maple.billing.subscription_plan_ids": "",
		"maple.billing.subscription_excluded": "",
		"maple.billing.trials_used": "",
		"maple.billing.has_active_plan": false,
		"maple.billing.has_plan_history": false,
	})

	// survives an error-shaped payload with no subscriptions array
	// `getCustomer` annotates BEFORE `ensureOk`, so it sees Autumn's error
	// bodies too — the summary must never be the thing that fails the request.
	const summary = summariseSubscriptions({ code: "autumn_api_error", message: "boom" })
	assert.strictEqual(summary["maple.billing.subscription_count"], 0)
	assert.strictEqual(summary["maple.billing.has_plan_history"], false)

	// marks a row missing planId or status without shifting the columns
	assert.deepStrictEqual(
		summariseSubscriptions({ subscriptions: [{ status: "expired" }, { planId: "pro" }] }),
		{
			"maple.billing.subscription_count": 2,
			"maple.billing.subscription_statuses": "expired,-",
			"maple.billing.subscription_plan_ids": "-,pro",
			"maple.billing.subscription_excluded": "-,-",
			"maple.billing.trials_used": "",
			"maple.billing.has_active_plan": false,
			"maple.billing.has_plan_history": true,
		},
	)
})

describe("resolveAttachConflict", () => {
	const conflict = new BillingConflictError({
		message: "Customer already has this plan",
		code: "already_attached",
		upstreamStatus: 409,
	})

	const customerRead = (response: unknown, statusCode = 200) =>
		Effect.succeed({ statusCode, response } satisfies AutumnResult)

	it("answers success when the customer already holds the plan", async () => {
		{
			// The double-click case that produced 5 of our 9 attach 502s: the first
			// attach succeeded, the page sat on the old DOM while the browser navigated
			// to Stripe, and the customer clicked again. Telling someone who has just
			// paid that their purchase failed is the worst outcome available here.
			const result = await Effect.runPromise(
				resolveAttachConflict(customerRead(activePlanResponse), "startup", conflict),
			)
			assert.deepStrictEqual(result, {})
		}
		{
			// re-fails when the conflict was about something else
			// 409 is not exclusively "already attached", so a conflict we cannot
			// explain must keep its status rather than be swallowed as success.
			const error = await Effect.runPromise(
				Effect.flip(resolveAttachConflict(customerRead(noPlanResponse), "startup", conflict)),
			)
			assert.strictEqual(error._tag, "@maple/http/errors/BillingConflictError")
		}
		{
			// re-fails when the customer holds a DIFFERENT plan
			const error = await Effect.runPromise(
				Effect.flip(resolveAttachConflict(customerRead(activePlanResponse), "enterprise", conflict)),
			)
			assert.strictEqual(error._tag, "@maple/http/errors/BillingConflictError")
		}
		{
			// re-fails when the confirming read itself fails
			// No confirmation means no licence to call it a success.
			const error = await Effect.runPromise(
				Effect.flip(
					resolveAttachConflict(customerRead({ message: "boom" }, 503), "startup", conflict),
				),
			)
			assert.strictEqual(error._tag, "@maple/http/errors/BillingConflictError")
		}
		{
			// counts a trialing subscription Autumn reports as active
			// Autumn reports trials as `active`; a trialist re-clicking Subscribe is
			// the exact population this incident came from.
			const trialing = {
				id: ORG,
				subscriptions: [{ planId: "startup", status: "active", trialEndsAt: 9_999_999_999_000 }],
			}
			const result = await Effect.runPromise(
				resolveAttachConflict(customerRead(trialing), "startup", conflict),
			)
			assert.deepStrictEqual(result, {})
		}
	})
})

// Changing the subscription and opening the Stripe portal are org-wide spend
// decisions, gated like every other billing write in the group.
describe("billing writes over HTTP", () => {
	class BillingOnlyApi extends HttpApi.make("MapleInternalApi")
		.add(BillingApiGroup)
		.middleware(ApiSchemaErrors)
		.middleware(ApiUnexpectedErrors) {}

	const decodeTenant = Schema.decodeUnknownSync(CurrentTenant.TenantSchema)
	const PAYER_ORG = Schema.decodeSync(OrgId)("org_billing_payer")
	const tenantWithRoles = (roles: ReadonlyArray<string>, custom?: ReadonlyArray<Policy.Permission>) =>
		decodeTenant({
			orgId: ORG,
			userId: "user_billing_test",
			roles,
			permissions: Policy.grantsOf(roles, custom),
			authMode: "self_hosted",
		})

	const die = () => Effect.die(new Error("not reachable once the admin gate rejects"))

	/** A member org's resolver: reads bill to `payer`, writes are refused. */
	const billedThroughResolver = (payer: OrgId) =>
		Layer.succeed(BillingCustomerResolver, {
			billingOrgId: () => Effect.succeed(payer),
			customerFor: () => Effect.succeed(BillingCustomerId.make(payer)),
			requireOwnBilling: () =>
				Effect.fail(
					new BillingManagedByBillingOrgError({ message: "billed elsewhere", billingOrgId: payer }),
				),
			readLink: () => Effect.succeedSome(payer),
			forget: () => Effect.void,
		})

	const billingEnvLayer = Env.layer.pipe(
		Layer.provideMerge(
			ConfigProvider.layer(
				ConfigProvider.fromUnknown({
					TINYBIRD_HOST: "https://api.tinybird.co",
					TINYBIRD_TOKEN: "test-token",
					MAPLE_AUTH_MODE: "self_hosted",
					MAPLE_ROOT_PASSWORD: "test-root-password",
					MAPLE_APP_BASE_URL: "https://maple.test",
					MAPLE_API_BASE_URL: "https://api.maple.test",
					MAPLE_ENVIRONMENT: "production",
					MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
					MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
				}),
			),
		),
	)

	const makeHarness = (
		roles: ReadonlyArray<string>,
		overrides: {
			readonly autumn?: object
			readonly organizations?: object
			readonly auth?: object
			readonly stripe?: Partial<StripeClientApi>
			/** The org this one is billed through, when it is a member org. */
			readonly billedThrough?: OrgId
			readonly billingOrgs?: object
			readonly codeReviews?: object
			readonly dailySpend?: object
			/** What an `org:custom` member holds. */
			readonly custom?: ReadonlyArray<Policy.Permission>
		} = {},
	) => {
		const routes = HttpApiBuilder.layer(BillingOnlyApi).pipe(
			Layer.provide(HttpBillingLive),
			Layer.provide(ApiErrorBoundaryLive),
			Layer.provideMerge(billingEnvLayer),
			Layer.provideMerge(
				Layer.succeed(
					CurrentTenant.SessionAuthorization,
					CurrentTenant.SessionAuthorization.of({
						bearer: (httpEffect) =>
							Effect.provideService(
								httpEffect,
								CurrentTenant.Context,
								tenantWithRoles(roles, overrides.custom),
							),
					}),
				),
			),
			Layer.provideMerge(Layer.succeed(EdgeCacheService, makeCache())),
			Layer.provideMerge(Layer.succeed(DailySpendService, { get: die, ...overrides.dailySpend })),
			Layer.provideMerge(
				Layer.succeed(PrReviewAnalyticsService, {
					analytics: die,
					listReviews: die,
					getReview: die,
					listFindings: die,
					spend: die,
					...overrides.codeReviews,
				}),
			),
			Layer.provideMerge(
				overrides.billedThrough === undefined
					? BillingCustomerResolver.standalone
					: billedThroughResolver(overrides.billedThrough),
			),
			Layer.provideMerge(
				Layer.succeed(BillingOrgService, {
					members: () => Effect.succeed([]),
					...overrides.billingOrgs,
				} as never),
			),
			Layer.provideMerge(
				Layer.succeed(ProductEventsService, { track: die, trackAll: die, enabled: false }),
			),
			Layer.provideMerge(Layer.mock(StripeClient)(overrides.stripe ?? {})),
			Layer.provideMerge(
				Layer.succeed(OrganizationService, { retrieve: die, ...overrides.organizations } as never),
			),
			Layer.provideMerge(
				Layer.succeed(AuthService, {
					getVerifiedPrimaryEmail: () => Effect.succeed(null),
					...overrides.auth,
				} as never),
			),
			Layer.provideMerge(
				Layer.succeed(AutumnClient, {
					attach: die,
					openCustomerPortal: die,
					...overrides.autumn,
				} as never),
			),
		)
		const { handler, dispose } = HttpRouter.toWebHandler(
			routes.pipe(Layer.provide(HttpServer.layerServices)),
			{ disableLogger: true },
		)

		const send = (method: string) => async (path: string, body?: unknown) => {
			const response = await handler(
				new Request(`http://maple.test${path}`, {
					method,
					headers: { authorization: "Bearer test-token", "content-type": "application/json" },
					...Option.match(Option.fromUndefinedOr(body), {
						onNone: () => undefined,
						onSome: (body) => ({ body: JSON.stringify(body) }),
					}),
				}),
				Context.empty(),
			)
			const text = await response.text()
			return { status: response.status, body: text.length === 0 ? null : JSON.parse(text) }
		}

		return { get: send("GET"), post: send("POST"), put: send("PUT"), dispose }
	}

	it("refuses attach from a non-admin member", async () => {
		const harness = makeHarness(["org:member"])
		try {
			const response = await harness.post("/internal/billing/attach", { planId: "startup" })
			assert.strictEqual(response.status, 403)
			assert.strictEqual(response.body._tag, "@maple/http/errors/BillingForbiddenError")
		} finally {
			await harness.dispose()
		}
	})

	describe("attach trial terms", () => {
		const DAY_MS = 24 * 60 * 60 * 1000
		type AttachOptions = {
			readonly planId: string
			readonly successUrl?: string | undefined
			readonly trialDays?: number | null | undefined
		}

		// An admin attaching with the given subscriptions on file; records every attach and customer read.
		const attachWith = async (
			planId: string,
			subscriptions: ReadonlyArray<Record<string, unknown>>,
			autumnState: {
				readonly trialsUsed?: ReadonlyArray<string>
				readonly isTrialMissing?: boolean
				/** The acting member's verified email. */
				readonly memberEmail?: string
			} = {},
		) => {
			const attaches: Array<AttachOptions> = []
			const identities: Array<unknown> = []
			let customerReads = 0
			const harness = makeHarness(["org:admin"], {
				auth: { getVerifiedPrimaryEmail: () => Effect.succeed(autumnState.memberEmail ?? null) },
				organizations: {
					retrieve: () =>
						Effect.succeed({
							id: ORG,
							name: null,
							slug: null,
							imageUrl: null,
							createdAtMs: null,
						}),
				},
				autumn: {
					getOrCreateCustomer: (
						_customer: string,
						options: { readonly expand: ReadonlyArray<string> },
					) =>
						Effect.sync(() => {
							// Only the trial-terms read; the cached read ahead of attach looks for an email.
							if (!options.expand.includes("subscriptions.plan")) customerReads += 1
							return {
								statusCode: 200,
								response: {
									id: ORG,
									subscriptions,
									trialsUsed: Arr.map(autumnState.trialsUsed ?? [], (id) => ({
										planId: id,
									})),
								},
							}
						}),
					updateCustomerIdentity: (_customerId: string, identity: unknown) =>
						Effect.sync(() => {
							identities.push(identity)
							return { statusCode: 200, response: { id: ORG } }
						}),
					attach: (_customerId: string, options: AttachOptions) =>
						Effect.sync(() => {
							attaches.push(options)
							return autumnState.isTrialMissing === true && options.planId === "trial"
								? {
										statusCode: 404,
										response: {
											message: "Product trial not found",
											code: "product_not_found",
										},
									}
								: {
										statusCode: 200,
										response: { paymentUrl: "https://checkout.stripe.test/c" },
									}
						}),
				},
			})
			try {
				const response = await harness.post("/internal/billing/attach", { planId })
				return { response, attaches, customerReads, identities }
			} finally {
				await harness.dispose()
			}
		}

		it("starts the trial on the plan's own terms for an org that never had a plan", async () => {
			{
				const { response, attaches } = await attachWith("trial", [])
				assert.strictEqual(response.status, 200)
				assert.deepStrictEqual(response.body, { paymentUrl: "https://checkout.stripe.test/c" })
				assert.strictEqual(attaches.length, 1)
				assert.strictEqual(attaches[0]?.planId, "trial")
				assert.isUndefined(attaches[0]?.trialDays)
			}
			{
				// gives a no-card trial's customer the member's email, which only checkout used to set
				const { response, attaches, identities } = await attachWith("trial", [], {
					memberEmail: "ada@acme.test",
				})
				assert.strictEqual(response.status, 200)
				assert.strictEqual(attaches[0]?.planId, "trial")
				assert.deepStrictEqual(identities, [{ email: "ada@acme.test" }])
			}
			{
				// answers a second trial click while the trial runs as done, without attaching again
				const { response, attaches } = await attachWith("trial", [
					{
						planId: "trial",
						status: "active",
						trialEndsAt: DateTime.nowUnsafe().epochMilliseconds + 10 * DAY_MS,
					},
				])
				assert.strictEqual(response.status, 200)
				assert.deepStrictEqual(response.body, {})
				assert.deepStrictEqual(attaches, [])
			}
			{
				// refuses a second trial once the org has had any plan
				const histories = [
					[
						{
							planId: "trial",
							status: "expired",
							trialEndsAt: DateTime.nowUnsafe().epochMilliseconds - DAY_MS,
						},
					],
					[{ planId: "startup", status: "expired" }],
				]
				const outcomes = []
				for (const subscriptions of histories) {
					const { response, attaches } = await attachWith("trial", subscriptions)
					outcomes.push([response.status, response.body._tag, attaches.length])
				}
				assert.deepStrictEqual(outcomes, [
					[409, "@maple/http/errors/BillingConflictError", 0],
					[409, "@maple/http/errors/BillingConflictError", 0],
				])
			}
			{
				// refuses a trial Autumn counts as used even when no subscription row is left
				const { response, attaches } = await attachWith("trial", [], { trialsUsed: ["trial"] })
				assert.strictEqual(response.status, 409)
				assert.strictEqual(response.body._tag, "@maple/http/errors/BillingConflictError")
				assert.deepStrictEqual(attaches, [])
			}
		})

		it("falls back to a card trial on Startup while Autumn has no trial plan yet", async () => {
			{
				const { response, attaches } = await attachWith("trial", [], { isTrialMissing: true })
				assert.strictEqual(response.status, 200)
				assert.deepStrictEqual(response.body, { paymentUrl: "https://checkout.stripe.test/c" })
				assert.deepStrictEqual(
					Arr.map(attaches, (attach) => [attach.planId, attach.trialDays]),
					[
						["trial", undefined],
						["startup", 14],
					],
				)
			}
			{
				// carries the trial's days left onto Startup, bills now once it ended, and gives a first plan the card trial
				const running = await attachWith("startup", [
					{
						planId: "trial",
						status: "active",
						trialEndsAt: DateTime.nowUnsafe().epochMilliseconds + 8.5 * DAY_MS,
					},
				])
				const ended = await attachWith("startup", [
					{
						planId: "trial",
						status: "expired",
						trialEndsAt: DateTime.nowUnsafe().epochMilliseconds - DAY_MS,
					},
				])
				const neverTrialed = await attachWith("startup", [])
				// A plan held before gets no second trial. A no-card trial Autumn remembers with its row
				// gone (Autumn deletes it at the end) bills now, like one whose row is still there.
				const trialRemembered = await attachWith("startup", [], { trialsUsed: ["trial"] })
				const lapsed = await attachWith("startup", [{ planId: "startup", status: "expired" }])
				assert.deepStrictEqual(
					Arr.map(
						[running, ended, neverTrialed, trialRemembered, lapsed],
						({ response, attaches }) => [
							response.status,
							attaches.length,
							attaches[0]?.trialDays,
						],
					),
					[
						[200, 1, 9],
						[200, 1, null],
						[200, 1, 14],
						[200, 1, null],
						[200, 1, undefined],
					],
				)
			}
			{
				// attaches an add-on without reading the customer for trial terms
				const { response, attaches, customerReads } = await attachWith("bringyourowncloud", [
					{
						planId: "trial",
						status: "active",
						trialEndsAt: DateTime.nowUnsafe().epochMilliseconds + 8.5 * DAY_MS,
					},
				])
				assert.strictEqual(response.status, 200)
				assert.strictEqual(customerReads, 0)
				assert.strictEqual(attaches.length, 1)
				assert.isUndefined(attaches[0]?.trialDays)
			}
		})
	})

	it("shows the daily spend chart to telemetry readers and billing managers, and no one else", async () => {
		{
			const spend = new DailySpendResponse({ days: [], cycleStart: 1_000, cycleEnd: 2_000 })
			const overrides = {
				dailySpend: { get: () => Effect.succeed(spend) },
				autumn: {
					getOrCreateCustomer: () =>
						Effect.succeed({ statusCode: 200, response: { id: ORG, subscriptions: [] } }),
				},
			}
			const outcomes = []
			for (const custom of [["telemetry:read"], ["billing:manage"], []] as const) {
				const harness = makeHarness(["org:custom"], { ...overrides, custom })
				try {
					const response = await harness.get("/internal/billing/daily-spend")
					outcomes.push(response.status === 200 ? response.status : response.body.message)
				} finally {
					await harness.dispose()
				}
			}
			assert.deepStrictEqual(outcomes, [200, 200, Policy.denialFor("billing:manage").message])
		}
		{
			// answers a details save against a customer Stripe no longer has as unavailable
			const missing = {
				statusCode: 404,
				response: { message: "No such customer", code: "resource_missing", statusCode: 404 },
			}
			const harness = makeHarness(["org:admin"], {
				autumn: {
					getOrCreateCustomer: () =>
						Effect.succeed({ statusCode: 200, response: { id: ORG, stripeId: "cus_deleted" } }),
				},
				stripe: { updateCustomer: () => Effect.succeed(missing) },
			})
			try {
				const response = await harness.put("/internal/billing/profile", { name: "Acme GmbH" })
				assert.strictEqual(response.status, 409)
				assert.strictEqual(response.body._tag, "@maple/http/errors/BillingProfileUnavailableError")
			} finally {
				await harness.dispose()
			}
		}
		{
			// answers a tax-ID add against a customer Stripe no longer has as unavailable
			const missing = {
				statusCode: 404,
				response: { message: "No such customer", code: "resource_missing", statusCode: 404 },
			}
			const harness = makeHarness(["org:admin"], {
				autumn: {
					getOrCreateCustomer: () =>
						Effect.succeed({ statusCode: 200, response: { id: ORG, stripeId: "cus_deleted" } }),
				},
				stripe: { createTaxId: () => Effect.succeed(missing) },
			})
			try {
				const response = await harness.post("/internal/billing/profile/tax-ids", {
					type: "eu_vat",
					value: "DE123456789",
				})
				assert.strictEqual(response.status, 409)
				assert.strictEqual(response.body._tag, "@maple/http/errors/BillingProfileUnavailableError")
			} finally {
				await harness.dispose()
			}
		}
		{
			// refuses plan and portal changes from an org billed through another org
			const harness = makeHarness(["org:admin"], { billedThrough: PAYER_ORG })
			try {
				const attach = await harness.post("/internal/billing/attach", { planId: "startup" })
				assert.strictEqual(attach.status, 409)
				assert.strictEqual(attach.body._tag, "@maple/http/errors/BillingManagedByBillingOrgError")
				assert.strictEqual(attach.body.billingOrgId, PAYER_ORG)
				const portal = await harness.post("/internal/billing/portal", {
					returnUrl: "https://maple.test/settings/billing",
				})
				assert.strictEqual(portal.status, 409)
				assert.strictEqual(portal.body._tag, "@maple/http/errors/BillingManagedByBillingOrgError")
			} finally {
				await harness.dispose()
			}
		}
	})

	it("breaks AI credits down over the whole bill, and keeps the spend when the model split fails", async () => {
		{
			const SIBLING = Schema.decodeSync(OrgId)("org_billing_sibling")
			const spendOrgs: Array<ReadonlyArray<string>> = []
			const harness = makeHarness(["org:member"], {
				billedThrough: PAYER_ORG,
				billingOrgs: {
					members: (payer: OrgId) =>
						Effect.succeed(payer === PAYER_ORG ? [{ orgId: SIBLING }] : []),
				},
				codeReviews: {
					spend: (orgIds: ReadonlyArray<string>) =>
						Effect.sync(() => {
							spendOrgs.push(orgIds)
							return {
								reviews: 1,
								pullRequests: 1,
								credits: 0.05,
								unpricedReviews: 0,
								reReviews: 0,
								reReviewCredits: 0,
								repositories: [],
								topPullRequests: [],
							}
						}),
				},
				autumn: {
					getOrCreateCustomer: () =>
						Effect.succeed({
							statusCode: 200,
							response: {
								id: PAYER_ORG,
								subscriptions: [
									{
										planId: "startup",
										status: "active",
										currentPeriodStart: 1_000,
										currentPeriodEnd: 2_000_000_000_000,
									},
								],
							},
						}),
					aggregateEvents: (_customer: string, options: { readonly groupBy?: string }) =>
						Effect.succeed(
							options.groupBy === "properties.model"
								? { statusCode: 500, response: { message: "aggregate failed" } }
								: {
										statusCode: 200,
										response: {
											list: [
												{
													period: 0,
													values: { ai_credits: 0.05 },
													groupedValues: { ai_credits: { review: 0.05 } },
												},
											],
										},
									},
						),
				},
			})
			try {
				const response = await harness.get("/internal/billing/ai-credit-usage")
				assert.strictEqual(response.status, 200)
				assert.deepStrictEqual(response.body.bySource, [{ source: "review", credits: 0.05 }])
				assert.deepStrictEqual(response.body.byModel, [])
				assert.strictEqual(response.body.codeReview.reviews, 1)
				// The viewer is a member org: the breakdown covers the payer and every org it pays for.
				assert.deepStrictEqual(spendOrgs, [[PAYER_ORG, SIBLING]])
			} finally {
				await harness.dispose()
			}
		}
		{
			// refuses the Stripe customer portal from a non-admin member
			const harness = makeHarness(["org:member"])
			try {
				const response = await harness.post("/internal/billing/portal", {
					returnUrl: "https://maple.test/settings/billing",
				})
				assert.strictEqual(response.status, 403)
				assert.strictEqual(response.body._tag, "@maple/http/errors/BillingForbiddenError")
			} finally {
				await harness.dispose()
			}
		}
	})

	describe("identifying the Autumn customer before the portal", () => {
		const acme = {
			retrieve: () =>
				Effect.succeed({ id: ORG, name: "Acme Inc", slug: null, imageUrl: null, createdAtMs: null }),
		}
		const customerWithEmail = (email: string | null) => () =>
			Effect.succeed({ statusCode: 200, response: { id: ORG, email } })
		const openPortal = (calls: Array<string>) => () =>
			Effect.sync(() => {
				calls.push("portal")
				return { statusCode: 200, response: { url: "https://billing.stripe.test/session" } }
			})
		const recordIdentity =
			(calls: Array<string>, statusCode = 200) =>
			(_customer: string, identity: { readonly name?: string; readonly email?: string }) =>
				Effect.sync(() => {
					calls.push(`identify:${identity.name ?? "-"}:${identity.email ?? "-"}`)
					return { statusCode, response: { id: ORG } }
				})
		const portal = (harness: ReturnType<typeof makeHarness>) =>
			harness.post("/internal/billing/portal", { returnUrl: "https://maple.test/settings/billing" })

		it("names it after the org and gives it the member's email when it has none", async () => {
			{
				const calls: Array<string> = []
				const harness = makeHarness(["org:admin"], {
					organizations: acme,
					auth: { getVerifiedPrimaryEmail: () => Effect.succeed("ada@acme.test") },
					autumn: {
						getOrCreateCustomer: customerWithEmail(null),
						updateCustomerIdentity: recordIdentity(calls),
						openCustomerPortal: openPortal(calls),
					},
				})
				try {
					const response = await portal(harness)
					assert.strictEqual(response.status, 200)
					assert.deepStrictEqual(calls, ["identify:Acme Inc:ada@acme.test", "portal"])
				} finally {
					await harness.dispose()
				}
			}
			{
				// keeps the email the customer already has
				const calls: Array<string> = []
				const harness = makeHarness(["org:admin"], {
					organizations: acme,
					auth: { getVerifiedPrimaryEmail: () => Effect.succeed("ada@acme.test") },
					autumn: {
						getOrCreateCustomer: customerWithEmail("billing@acme.test"),
						updateCustomerIdentity: recordIdentity(calls),
						openCustomerPortal: openPortal(calls),
					},
				})
				try {
					const response = await portal(harness)
					assert.strictEqual(response.status, 200)
					assert.deepStrictEqual(calls, ["identify:Acme Inc:-", "portal"])
				} finally {
					await harness.dispose()
				}
			}
			{
				// still opens the portal when identifying the customer fails
				const calls: Array<string> = []
				const harness = makeHarness(["org:admin"], {
					organizations: acme,
					autumn: {
						getOrCreateCustomer: customerWithEmail(null),
						updateCustomerIdentity: recordIdentity(calls, 503),
						openCustomerPortal: openPortal(calls),
					},
				})
				try {
					const response = await portal(harness)
					assert.strictEqual(response.status, 200)
				} finally {
					await harness.dispose()
				}
			}
			{
				// creates the customer already identified when it does not exist yet
				const calls: Array<string> = []
				const harness = makeHarness(["org:admin"], {
					organizations: acme,
					auth: { getVerifiedPrimaryEmail: () => Effect.succeed("ada@acme.test") },
					autumn: {
						updateCustomerIdentity: recordIdentity(calls, 404),
						getOrCreateCustomer: (
							_customer: string,
							options: {
								readonly customerData?: {
									readonly name?: string | null
									readonly email?: string | null
								}
							},
						) =>
							Effect.sync(() => {
								if (options.customerData !== undefined) {
									calls.push(
										`create:${options.customerData.name}:${options.customerData.email}`,
									)
								}
								return { statusCode: 200, response: { id: ORG, email: null } }
							}),
						openCustomerPortal: openPortal(calls),
					},
				})
				try {
					const response = await portal(harness)
					assert.strictEqual(response.status, 200)
					assert.deepStrictEqual(calls, [
						"identify:Acme Inc:ada@acme.test",
						"create:Acme Inc:ada@acme.test",
						"portal",
					])
				} finally {
					await harness.dispose()
				}
			}
		})

		it("opens the portal without waiting on a stalled lookup", { timeout: 10_000 }, async () => {
			const calls: Array<string> = []
			const harness = makeHarness(["org:admin"], {
				organizations: { retrieve: () => Effect.never },
				autumn: {
					getOrCreateCustomer: customerWithEmail(null),
					openCustomerPortal: openPortal(calls),
				},
			})
			try {
				const response = await portal(harness)
				assert.strictEqual(response.status, 200)
			} finally {
				await harness.dispose()
			}
		})
	})

	it("gates /internal/billing/account/usage on telemetry:read or billing:manage and rejects scoped roles", async () => {
		const spend = new DailySpendResponse({ days: [], cycleStart: 1_000, cycleEnd: 2_000 })
		const overrides = {
			dailySpend: { get: () => Effect.succeed(spend) },
			autumn: {
				getOrCreateCustomer: () =>
					Effect.succeed({ statusCode: 200, response: { id: ORG, subscriptions: [] } }),
			},
		}
		const outcomes = []
		for (const custom of [["telemetry:read"], ["billing:manage"], [Policy.SCOPED_READ], []] as const) {
			const harness = makeHarness(["org:custom"], { ...overrides, custom })
			try {
				const response = await harness.get("/internal/billing/account/usage")
				outcomes.push(response.status)
			} finally {
				await harness.dispose()
			}
		}
		assert.deepStrictEqual(outcomes, [200, 200, 403, 403])

		// rejects untrusted redirect URLs on attach and customer portal without calling Autumn
		const harness = makeHarness(["org:admin"])
		try {
			for (const badUrl of [
				"https://evil.example/phish",
				"javascript:alert(1)",
				"https://user:pass@maple.test/settings/billing",
			]) {
				const attach = await harness.post("/internal/billing/attach", {
					planId: "startup",
					successUrl: badUrl,
				})
				assert.strictEqual(attach.status, 400, badUrl)
				assert.strictEqual(attach.body._tag, "@maple/http/errors/BillingRequestError")

				const portal = await harness.post("/internal/billing/portal", { returnUrl: badUrl })
				assert.strictEqual(portal.status, 400, badUrl)
				assert.strictEqual(portal.body._tag, "@maple/http/errors/BillingRequestError")
			}
		} finally {
			await harness.dispose()
		}
	})
})

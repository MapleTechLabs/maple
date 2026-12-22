// BOUNDARY-FILE: This module intentionally carries opaque values; callers decode them before domain use.
import {
	Context,
	Duration,
	Effect,
	Layer,
	Option,
	Redacted,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { BillingNotConfiguredError, BillingUpstreamError } from "@maple/domain/http"
import type { BillingCustomerId, BillingLimitType, UpdateBillingUsageAlert } from "@maple/domain/http"
import { readBillingConfig } from "./config"
import { autumnPost } from "./autumn-api"
import { replaceWith } from "@maple/strings"

/**
 * Autumn's REST surface, spoken directly.
 *
 * This replaces `autumn-js`'s `autumnHandler`, which was a thin RPC shim over a
 * Speakeasy-generated SDK: it POSTed `/v1/<op>` with a bearer token, renamed the
 * request keys camel→snake and the response keys snake→camel with Zod, and
 * wrapped the outcome as `{ statusCode, response }`. Everything it did for the
 * six routes we use is reproduced here in ~200 lines, without the ~1.6MB of
 * eagerly-constructed Zod schemas it pulled into the worker's module graph.
 *
 * Wire fidelity is deliberate: the request bodies below (including the defaults
 * the SDK's outbound schemas injected) and the `x-api-version` pin are
 * byte-for-byte what production sends today. The one intentional divergence is
 * that an Autumn 5xx is no longer rewritten into a synthetic 200 — see
 * `callAutumn`.
 */

/** What `autumnHandler` used to return, declared locally now that it's gone. */
export interface AutumnResult {
	readonly statusCode: number
	readonly response: unknown
}

/**
 * How a call can fail before Autumn ever answers, or when its answer is
 * unusable. An upstream *rejection* (any non-2xx) is NOT here — it flows
 * through as an `AutumnResult` and is classified by `classifyAutumn` in
 * `autumn-client.ts`.
 */
export type AutumnTransportFailure = BillingUpstreamError | BillingNotConfiguredError

/**
 * Identity fields Autumn accepts on `customers.get_or_create`. `attach` takes
 * none (see the note there); `customers.update` takes them for an existing customer.
 */
export interface AutumnCustomerData {
	readonly name?: string | null
	readonly email?: string | null
	readonly fingerprint?: string | null
	readonly metadata?: Record<string, unknown> | null
}

/** `expand` values accepted by `customers.get_or_create`. */
export type CustomerExpand =
	| "invoices"
	| "invoice_previews"
	| "trials_used"
	| "rewards"
	| "entities"
	| "referrals"
	| "payment_method"
	| "subscriptions.plan"
	| "purchases.plan"
	| "balances.feature"
	| "flags.feature"
	| "billing_controls.auto_topups.purchase_limit"

export interface AutumnPlanCancel {
	readonly planId: string
	/** A running plan ends with the period it paid for; a scheduled one never starts. */
	readonly action: "cancel_end_of_cycle" | "cancel_immediately"
}

type AutumnRoute =
	| "getOrCreateCustomer"
	| "listCustomers"
	| "aggregateEvents"
	| "attach"
	| "previewAttach"
	| "openCustomerPortal"
	| "listPlans"
	| "updateSubscription"
	| "updateSubscriptions"
	| "updateCustomer"

const ROUTE_PATHS: Record<AutumnRoute, string> = {
	getOrCreateCustomer: "/v1/customers.get_or_create",
	listCustomers: "/v1/customers.list",
	aggregateEvents: "/v1/events.aggregate",
	attach: "/v1/billing.attach",
	previewAttach: "/v1/billing.preview_attach",
	openCustomerPortal: "/v1/billing.open_customer_portal",
	listPlans: "/v1/plans.list",
	updateSubscription: "/v1/billing.update",
	updateSubscriptions: "/v1/billing.multi_update",
	updateCustomer: "/v1/customers.update",
} satisfies Record<AutumnRoute, string>

/**
 * Autumn answers in snake_case; every schema in `@maple/domain/http` is
 * camelCase because `autumn-js` renamed the keys for us (Zod
 * `.transform(remap(...))`). Every remap in that SDK was exactly snake→camel,
 * so one deep transform reproduces all of them.
 *
 * Some fields carry keys that are DATA, not schema — feature ids like
 * `browser_sessions` / `product_events` / `ai_input_tokens`, group labels,
 * free-form metadata.
 * Camelizing those would silently break every feature lookup, so they are held
 * back. The SDK's inbound Zod schemas draw the line in two distinct places, and
 * so do we (the field's OWN key is always renamed either way — the SDK remapped
 * `grouped_values` → `groupedValues` while leaving everything under it alone):
 *
 * (a) `MODEL_RECORD_FIELDS` — `record(string, <remapped model>)`. The record's
 *     keys are data, its values are models the SDK remapped, so we keep the keys
 *     and camelize exactly one level down. `balances` is
 *     `record(string, Balance)` and `Balance` remaps `feature_id` → `featureId`;
 *     `flags` is `record(string, Flags)`; `total` (events.aggregate) is
 *     `record(string, { count, sum })`.
 *
 * (b) `OPAQUE_FIELDS` — records of free-form values, scalars, or further
 *     records-of-data. The SDK never descended into these at all, so the whole
 *     subtree passes through verbatim. `metadata` and `properties` are
 *     `record(string, any)` (renaming keys inside them corrupts user data),
 *     `grouped_values` is `record(string, record(string, number))` where BOTH
 *     levels are data, `values` is `record(string, number)`, and `filter_by` is
 *     `record(string, string)` (outbound-only in the SDK — listed for symmetry
 *     so a future inbound echo can't be mangled).
 */
const MODEL_RECORD_FIELDS = new Set(["balances", "flags", "total"])

const OPAQUE_FIELDS = new Set(["metadata", "properties", "grouped_values", "values", "filter_by"])

const toCamel = (key: string): string =>
	replaceWith(key, /_([a-z0-9])/g, (_, char = "") => Str.toUpperCase(char))

export const camelizeKeys = (value: unknown, renameOwnKeys = true): unknown => {
	// An array has no own keys to protect, so its items rename normally even when
	// it sits under a model-record field.
	if (Arr.isArray(value)) return Arr.map(value, (item) => camelizeKeys(item, true))
	if (value === null || typeof value !== "object") return value
	const out: Record<string, unknown> = {}
	for (const [key, child] of Rec.toEntries(value as Record<string, unknown>)) {
		out[renameOwnKeys ? toCamel(key) : key] = OPAQUE_FIELDS.has(key)
			? child
			: camelizeKeys(child, !MODEL_RECORD_FIELDS.has(key))
	}
	return out
}

const toBillingUpstreamError = (error: unknown) =>
	new BillingUpstreamError({
		message: error instanceof Error ? error.message : String(error),
	})

/** Ceiling on one billing call, so a stalled Autumn or Stripe cannot hang the request. */
export const BILLING_REQUEST_TIMEOUT = Duration.seconds(25)

export const withBillingTimeout =
	(vendor: string, route: string) =>
	<A, E, R>(call: Effect.Effect<A, E, R>): Effect.Effect<A, E | BillingUpstreamError, R> =>
		call.pipe(
			Effect.timeoutOrElse({
				duration: BILLING_REQUEST_TIMEOUT,
				orElse: () =>
					Effect.fail(
						new BillingUpstreamError({
							message: `${vendor} ${route} timed out after ${Duration.format(BILLING_REQUEST_TIMEOUT)}`,
						}),
					),
			}),
		)

const JsonBody = Schema.fromJsonString(Schema.Unknown)

const decodeJson = Schema.decodeEffect(JsonBody)

const parseJsonOption = Schema.decodeUnknownOption(JsonBody)

const trimTrailingSlash = (url: string) => Str.replace(/\/+$/, "")(url)

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === "object" && value !== null && !Arr.isArray(value)
		? (value as Record<string, unknown>)
		: undefined

/**
 * Keep the `{ message, code, statusCode }` body the SDK produced for a
 * failed call, so `upstreamMessage` in `autumn-client.ts` still surfaces
 * Autumn's own wording. An unparseable body leaves `message` off entirely
 * rather than inventing one — the caller then falls back to
 * `Billing request failed (<status>)`.
 */
const errorResponse = (statusCode: number, text: string): Record<string, unknown> => {
	const parsed = asRecord(Option.getOrUndefined(parseJsonOption(text)))
	const raw = parsed?.message ?? parsed?.error
	const code = parsed?.code
	return {
		...(typeof raw === "string" ? { message: raw } : undefined),
		code: typeof code === "string" ? code : "autumn_api_error",
		statusCode,
	}
}

const callAutumn = (
	client: HttpClient.HttpClient,
	secretKey: string | undefined,
	apiUrl: string,
	route: AutumnRoute,
	body: Record<string, unknown>,
): Effect.Effect<AutumnResult, AutumnTransportFailure> =>
	secretKey === undefined
		? // A missing key is OUR deployment fault, not Autumn's. This used to answer
			// 502, which pointed every investigation upstream at a service that was
			// never even called.
			Effect.fail(new BillingNotConfiguredError({ message: "Billing is not configured" }))
		: Effect.gen(function* () {
				const request = yield* HttpClientRequest.bodyJson(
					// The SDK pinned `x-api-version` 2.3.0 on every one of these routes, so
					// production has always sent it; `autumnPost` keeps it.
					HttpClientRequest.acceptJson(autumnPost(apiUrl, secretKey, ROUTE_PATHS[route])),
					body,
				).pipe(Effect.mapError(toBillingUpstreamError))
				const response = yield* client.execute(request).pipe(Effect.mapError(toBillingUpstreamError))
				const text = yield* response.text.pipe(Effect.mapError(toBillingUpstreamError))
				yield* Effect.annotateCurrentSpan({ "http.response.status_code": response.status })

				// 204 never fires for the routes we call, but the SDK mapped it to a
				// null body and the cache round-trips whatever we return.
				if (response.status === 204) return { statusCode: 204, response: null }

				if (response.status >= 200 && response.status < 300) {
					// An empty 2xx body is a failure, not an empty success. The SDK's
					// `JSON.parse("")` threw and the call surfaced as a synthetic 500,
					// which every caller's `ensureOk` turned into a 502. Returning `{}`
					// would instead poison the 5s `getOrCreateCustomer` cache entry and
					// let `attach` answer 200 with no `paymentUrl` (`AttachResult` is
					// all-optional, so `{}` decodes cleanly).
					if (text.length === 0) {
						return yield* new BillingUpstreamError({
							message: `Autumn returned an empty body for ${route} (HTTP ${response.status})`,
						})
					}
					const json = yield* decodeJson(text).pipe(Effect.mapError(toBillingUpstreamError))
					return { statusCode: response.status, response: camelizeKeys(json) }
				}

				// Non-2xx flows through as a result, NOT a failure: `readCustomerCached`
				// and `invalidateCustomer` both branch on `statusCode`. Unlike the SDK
				// we do not fail open — a 5xx stays a 5xx instead of being rewritten
				// into a synthetic 200 with a stub customer.
				const errorBody = errorResponse(response.status, text)
				// Autumn's own error identifier, on the span. This is the only place a
				// rejection stays diagnosable once the route collapses it: on a pure
				// read an upstream 4xx becomes a generic 502 by design, so without this
				// attribute there is nothing left to tell us WHY Autumn refused.
				if (typeof errorBody.code === "string") {
					yield* Effect.annotateCurrentSpan({ "maple.autumn.code": errorBody.code })
				}
				return { statusCode: response.status, response: errorBody }
			}).pipe(
				withBillingTimeout("Autumn", route),
				Effect.withSpan("autumn.request", { attributes: { "maple.autumn.route": route } }),
			)

type AutumnCall = Effect.Effect<AutumnResult, AutumnTransportFailure>

/** One spend limit on the wire. `featureId` is a plain string so caps on features we don't model survive a merge. */
export interface AutumnSpendLimitInput {
	readonly featureId: string
	readonly enabled: boolean
	readonly limitType?: BillingLimitType
	readonly overageLimit?: number
}

/**
 * Autumn REPLACES each list it is given (`customers.update` assigns
 * `spend_limits` / `usage_alerts` wholesale), so a list must be the full desired
 * set. An omitted list is left untouched.
 */
export interface AutumnBillingControlsUpdate {
	readonly spendLimits?: ReadonlyArray<AutumnSpendLimitInput>
	readonly usageAlerts?: ReadonlyArray<UpdateBillingUsageAlert>
}

export interface AutumnClientApi {
	readonly getOrCreateCustomer: (
		customerId: BillingCustomerId,
		options: {
			readonly expand: ReadonlyArray<CustomerExpand>
			readonly customerData?: AutumnCustomerData | undefined
			/**
			 * Force the linked Stripe customer into existence now. Autumn otherwise
			 * creates it lazily on the first billing operation, and the billing
			 * details (name, address, tax IDs) have nowhere to live until it exists.
			 */
			readonly createInStripe?: boolean | undefined
		},
	) => AutumnCall
	/** One page of every customer with its subscriptions; `nextCursor` in the answer reads the next. */
	readonly listCustomers: (options: { readonly cursor?: string | undefined }) => AutumnCall
	/**
	 * Always an explicit window. Autumn's named `1bc` range is NOT "the current
	 * cycle since the last reset": it looks backward one cycle-length from now
	 * (`calculateBillingCycleResult` in its analytics utils), so mid-cycle it
	 * sums most of the PREVIOUS cycle too and overstated every usage card 3-4x.
	 */
	readonly aggregateEvents: (
		customerId: BillingCustomerId,
		options: {
			readonly featureId: ReadonlyArray<string> | string
			/** Epoch ms, `start < end`. */
			readonly customRange: { readonly start: number; readonly end: number }
			/** An event property to split each day by, e.g. `properties.source`. */
			readonly groupBy?: string | undefined
		},
	) => AutumnCall
	readonly attach: (
		customerId: BillingCustomerId,
		options: {
			readonly planId: string
			readonly successUrl?: string | undefined
			/** Trial days, card required; `null` bills now; absent keeps the plan's own trial. */
			readonly trialDays?: number | null | undefined
		},
	) => AutumnCall
	readonly previewAttach: (
		customerId: BillingCustomerId,
		options: { readonly planId: string },
	) => AutumnCall
	readonly openCustomerPortal: (
		customerId: BillingCustomerId,
		options: { readonly returnUrl?: string | undefined },
	) => AutumnCall
	readonly listPlans: (customerId: BillingCustomerId | undefined) => AutumnCall
	/**
	 * Apply a config-defined reward as a discount on the customer's existing
	 * subscription to `planId`. The onboarding checklist is the only caller.
	 */
	readonly applyReward: (
		customerId: BillingCustomerId,
		options: { readonly planId: string; readonly rewardId: string },
	) => AutumnCall
	/** Cancels several of the customer's plans in one request: all of them, or none. */
	readonly cancelPlans: (
		customerId: BillingCustomerId,
		cancels: ReadonlyArray<AutumnPlanCancel>,
	) => AutumnCall
	/**
	 * Customer billing controls live on the canonical REST surface — `autumnHandler`
	 * never exposed an RPC route for them, so this call was always hand-rolled. Its
	 * explicit `x-api-version` pin matches the routes above, which send the same
	 * version the SDK defaulted to.
	 */
	readonly updateCustomerBillingControls: (
		customerId: BillingCustomerId,
		controls: AutumnBillingControlsUpdate,
	) => AutumnCall
	/** Sets only the fields given; Autumn leaves the others as they are. */
	readonly updateCustomerIdentity: (
		customerId: BillingCustomerId,
		identity: AutumnCustomerIdentity,
	) => AutumnCall
}

/** The identity fields Maple stamps on an existing customer through `customers.update`. */
export interface AutumnCustomerIdentity {
	readonly name?: string
	readonly email?: string
}

const customerDataFields = (data: AutumnCustomerData | undefined): Record<string, unknown> =>
	data === undefined
		? {}
		: {
				...Option.match(Option.fromUndefinedOr(data.name), {
					onNone: () => undefined,
					onSome: (name) => ({ name }),
				}),
				...Option.match(Option.fromUndefinedOr(data.email), {
					onNone: () => undefined,
					onSome: (email) => ({ email }),
				}),
				...Option.match(Option.fromUndefinedOr(data.fingerprint), {
					onNone: () => undefined,
					onSome: (fingerprint) => ({ fingerprint }),
				}),
				...Option.match(Option.fromUndefinedOr(data.metadata), {
					onNone: () => undefined,
					onSome: (metadata) => ({ metadata }),
				}),
			}

const callUpdateBillingControls = (
	client: HttpClient.HttpClient,
	secretKey: string | undefined,
	apiUrl: string,
	customerId: BillingCustomerId,
	controls: AutumnBillingControlsUpdate,
): Effect.Effect<AutumnResult, AutumnTransportFailure> =>
	secretKey === undefined
		? Effect.fail(new BillingNotConfiguredError({ message: "Billing is not configured" }))
		: Effect.gen(function* () {
				const request = yield* HttpClientRequest.bodyJson(
					autumnPost(apiUrl, secretKey, ROUTE_PATHS.updateCustomer),
					{
						customer_id: customerId,
						billing_controls: {
							...Option.match(Option.fromUndefinedOr(controls.spendLimits), {
								onNone: () => undefined,
								onSome: (spendLimits) => ({
									spend_limits: Arr.map(spendLimits, (limit) => ({
										feature_id: limit.featureId,
										enabled: limit.enabled,
										limit_type: limit.limitType,
										overage_limit: limit.overageLimit,
									})),
								}),
							}),
							...Option.match(Option.fromUndefinedOr(controls.usageAlerts), {
								onNone: () => undefined,
								onSome: (usageAlerts) => ({
									usage_alerts: Arr.map(usageAlerts, (alert) => ({
										feature_id: alert.featureId,
										enabled: alert.enabled,
										threshold: alert.threshold,
										threshold_type: alert.thresholdType,
										...(alert.name ? { name: alert.name } : undefined),
									})),
								}),
							}),
						},
					},
				).pipe(Effect.mapError(toBillingUpstreamError))
				const response = yield* client.execute(request).pipe(Effect.mapError(toBillingUpstreamError))
				const text = yield* response.text.pipe(Effect.mapError(toBillingUpstreamError))
				yield* Effect.annotateCurrentSpan({ "http.response.status_code": response.status })
				const responseBody =
					text.length === 0
						? {}
						: yield* decodeJson(text).pipe(Effect.mapError(toBillingUpstreamError))
				return { statusCode: response.status, response: responseBody } satisfies AutumnResult
			}).pipe(
				withBillingTimeout("Autumn", "updateCustomerBillingControls"),
				Effect.withSpan("autumn.request", {
					attributes: { "maple.autumn.route": "updateCustomerBillingControls" },
				}),
			)

/** The most the pinned API version takes in one page. */
const CUSTOMER_LIST_PAGE_SIZE = 1000

/**
 * Autumn's REST routes, bound to the worker's credentials and one `HttpClient`.
 *
 * The client is captured at layer build (`Layer.provide(FetchHttpClient.layer)`),
 * so every returned effect is an `Effect<AutumnResult, BillingUpstreamError>`
 * with `R = never` — which is what lets `readCustomerCached` take the call
 * itself, and keeps the billing route groups free of an `HttpClient` requirement.
 *
 * A missing `AUTUMN_SECRET_KEY` is deliberately NOT a layer failure: local dev
 * runs unconfigured and boot must not depend on billing. The unwrap happens once
 * here, the check stays per call.
 */
export class AutumnClient extends Context.Service<AutumnClient, AutumnClientApi>()(
	"@maple/backend/services/billing/AutumnClient",
	{
		make: Effect.gen(function* () {
			const billing = yield* readBillingConfig
			const httpClient = yield* HttpClient.HttpClient
			const secretKey = Option.match(billing.AUTUMN_SECRET_KEY, {
				onNone: () => undefined,
				onSome: (value) => Redacted.value(value),
			})
			const apiUrl = trimTrailingSlash(billing.AUTUMN_API_URL)

			const call = (route: AutumnRoute, body: Record<string, unknown>) =>
				callAutumn(httpClient, secretKey, apiUrl, route, body)

			return {
				getOrCreateCustomer: (customerId, { expand, customerData, createInStripe }) =>
					call("getOrCreateCustomer", {
						customer_id: customerId,
						...customerDataFields(customerData),
						// Only when asked: the default read path must stay byte-for-byte
						// what production has always sent.
						...Option.match(Option.fromUndefinedOr(createInStripe), {
							onNone: () => undefined,
							onSome: (createInStripe) => ({ create_in_stripe: createInStripe }),
						}),
						// The SDK's custom handler appended this unconditionally, and the
						// billing UI reads `balances` — keep appending it.
						expand: [...expand, "balances.feature"],
					}),

				listCustomers: ({ cursor }) =>
					call("listCustomers", {
						limit: CUSTOMER_LIST_PAGE_SIZE,
						// A legacy free plan is only told by its name.
						expand: ["subscriptions.plan"],
						// The name matters: Autumn ignores `cursor` and answers page one again.
						...Option.match(Option.fromUndefinedOr(cursor), {
							onNone: () => undefined,
							onSome: (cursor) => ({ start_cursor: cursor }),
						}),
					}),

				aggregateEvents: (customerId, { featureId, customRange, groupBy }) =>
					call("aggregateEvents", {
						customer_id: customerId,
						feature_id: featureId,
						custom_range: { start: customRange.start, end: customRange.end },
						// Zod default on the SDK's outbound params — genuinely on the wire.
						bin_size: "day",
						...Option.match(Option.fromUndefinedOr(groupBy), {
							onNone: () => undefined,
							onSome: (groupBy) => ({ group_by: groupBy }),
						}),
					}),

				// `customer_data` is deliberately absent: `/v1/billing.attach` has no
				// identity fields in API 2.3.0, and the SDK silently discarded the
				// `customerData` we handed it here. Pre-identifying the buyer would need a
				// separate `customers.get_or_create` call on the checkout path — a real
				// change, not a port.
				attach: (customerId, { planId, successUrl, trialDays }) =>
					call("attach", {
						customer_id: customerId,
						plan_id: planId,
						redirect_mode: "if_required", // Zod default on the SDK's outbound params.
						// Only when the caller has one: Autumn falls back to its configured
						// default otherwise, and an explicit `undefined` is not "absent" on
						// the wire for every JSON encoder.
						...Option.match(Option.fromUndefinedOr(successUrl), {
							onNone: () => undefined,
							onSome: (successUrl) => ({ success_url: successUrl }),
						}),
						// Overrides the plan's trial and skips Autumn's once-per-customer check.
						...Option.match(Option.fromUndefinedOr(trialDays), {
							onNone: () => undefined,
							onSome: (trialDays) => ({
								free_trial:
									trialDays === null
										? null
										: {
												duration_length: trialDays,
												duration_type: "day",
												card_required: true,
											},
							}),
						}),
					}),

				previewAttach: (customerId, { planId }) =>
					call("previewAttach", {
						customer_id: customerId,
						plan_id: planId,
						redirect_mode: "if_required",
					}),

				openCustomerPortal: (customerId, { returnUrl }) =>
					call("openCustomerPortal", {
						customer_id: customerId,
						...Option.match(Option.fromUndefinedOr(returnUrl), {
							onNone: () => undefined,
							onSome: (returnUrl) => ({ return_url: returnUrl }),
						}),
					}),

				// The only route Autumn marks customer-optional: an onboarding token gap
				// still serves the public catalog.
				listPlans: (customerId) =>
					call("listPlans", customerId === undefined ? {} : { customer_id: customerId }),

				applyReward: (customerId, { planId, rewardId }) =>
					call("updateSubscription", {
						customer_id: customerId,
						plan_id: planId,
						discounts: [{ reward_id: rewardId }],
					}),

				cancelPlans: (customerId, cancels) =>
					call("updateSubscriptions", {
						customer_id: customerId,
						updates: Arr.map(cancels, (cancel) => ({
							plan_id: cancel.planId,
							cancel_action: cancel.action,
						})),
					}),

				updateCustomerBillingControls: (customerId, controls) =>
					callUpdateBillingControls(httpClient, secretKey, apiUrl, customerId, controls),

				updateCustomerIdentity: (customerId, { name, email }) =>
					call("updateCustomer", {
						customer_id: customerId,
						...Option.match(Option.fromUndefinedOr(name), {
							onNone: () => undefined,
							onSome: (name) => ({ name }),
						}),
						...Option.match(Option.fromUndefinedOr(email), {
							onNone: () => undefined,
							onSome: (email) => ({ email }),
						}),
					}),
			} satisfies AutumnClientApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(FetchHttpClient.layer))
}

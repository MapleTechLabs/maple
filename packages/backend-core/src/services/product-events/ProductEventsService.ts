import {
	Number as Num,
	DateTime,
	Array as Arr,
	Clock,
	Context,
	Effect,
	Layer,
	Option,
	Redacted,
	Schema,
	Record as Rec,
	String as Str,
} from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { nonInterruptCause } from "@maple/backend-platform/describe-cause"
import { Env } from "@maple/backend-platform/Env"
import { ProductEventsIngestKey } from "@maple/infra/secrets"

/**
 * Server-side product events for Maple's own funnel (`signup_completed`,
 * `plan_started`, …). Each call POSTs one NDJSON line to the ingest gateway's
 * `POST /v1/events`, authenticated with the same ingest key the API uses for its
 * own telemetry, so the rows land in the dogfood org next to the browser
 * `track()` events from `maple-web` / `maple-landing`.
 *
 * `track` never fails the caller: the request is bounded (timeout + one retry)
 * and any failure is logged at debug and swallowed. It runs INLINE rather than
 * on a forked fiber — on Workers a fiber forked into the request scope is
 * interrupted the moment the response is returned, and the worker never hands
 * `ExecutionContext.waitUntil` into the Effect graph (see
 * `OrgClickHouseSettingsService.refreshCachedSettings`), so "fire-and-forget"
 * would silently drop most events. Callers that cannot afford ~1 RTT wrap it in
 * `forkRequestScoped` themselves.
 *
 * Wire contract (mirrors `/v1/sessionEvents` sanitising): `name` ≤ 128 chars,
 * not `$`-prefixed; ≤ 32 attributes, key ≤ 64, value ≤ 1024. Excess is trimmed
 * here so a malformed emit degrades to a shorter row rather than a 400.
 * `group_set_once` properties are held to the same caps.
 */

export class ProductEventsError extends Schema.TaggedError<ProductEventsError>()(
	"@maple/backend/services/product-events/ProductEventsError",
	{
		message: Schema.String,
		status: Schema.optionalKey(Schema.Number),
		cause: Schema.optionalKey(Schema.Defect()),
	},
) {}

export type ProductEventName =
	| "signup_completed"
	| "plan_checkout_started"
	| "plan_started"
	| "plan_changed"
	| "plan_cancelled"
	| "member_joined"
	| "member_removed"
	| "first_data_received"
	/** A feature action from the audit log; `feature` and `action` name it. */
	| "feature_used"

export interface ProductEventInput {
	readonly name: ProductEventName
	readonly userId?: string | undefined
	readonly groupId?: string | undefined
	readonly attributes?: Readonly<Record<string, string>> | undefined
	/**
	 * Account properties written on `groupId` only where they have no value yet (the events
	 * API's `group_set_once`), so every event of that org can be broken down by them.
	 */
	readonly groupSetOnce?: Readonly<Record<string, string>> | undefined
	/** Epoch ms; defaults to now. Webhooks pass the provider's own timestamp. */
	readonly timestamp?: number | undefined
}

/** The Worker that emitted the event. */
export type ProductEventServiceName = "maple-api" | "maple-ai" | "maple-alerting" | "maple-pollers"

/** One NDJSON line as the ingest gateway expects it. Exported for tests. */
export interface ProductEventLine {
	readonly name: string
	readonly timestamp: string
	readonly source: "server"
	readonly service_name: ProductEventServiceName
	readonly user_id?: string
	readonly group_id?: string
	readonly attributes?: Record<string, string>
	readonly group_set_once?: Record<string, string>
}

export interface ProductEventsApi {
	/** Emit an event. Never fails; a dropped event is logged at debug. */
	readonly track: (event: ProductEventInput) => Effect.Effect<void>
	/** Emit several events in one request. Never fails; a dropped batch is logged at debug. */
	readonly trackAll: (events: ReadonlyArray<ProductEventInput>) => Effect.Effect<void>
	/** Whether an ingest key is configured — `track` is a no-op otherwise. */
	readonly enabled: boolean
}

export const PRODUCT_EVENTS_PATH = "/v1/events"
const MAX_NAME_LENGTH = 128
const MAX_ATTRIBUTES = 32
const MAX_ATTRIBUTE_KEY = 64
const MAX_ATTRIBUTE_VALUE = 1024
const REQUEST_TIMEOUT = "2500 millis"
const RETRIES = 1

const trimTrailingSlash = (url: string) => Str.replace(/\/+$/, "")(url)

const sanitizeAttributes = (
	attributes: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined => {
	if (attributes === undefined) return undefined
	const out: Record<string, string> = {}
	let count = 0
	for (const [key, value] of Rec.toEntries(attributes)) {
		if (count >= MAX_ATTRIBUTES) break
		if (key.length === 0 || key.length > MAX_ATTRIBUTE_KEY) continue
		if (typeof value !== "string" || value.length === 0) continue
		out[key] = value.length > MAX_ATTRIBUTE_VALUE ? Str.slice(0, MAX_ATTRIBUTE_VALUE)(value) : value
		count = Num.increment(count)
	}
	return count === 0 ? undefined : out
}

/** Pure projection input → wire line. Exported so the shape is testable without HTTP. */
export const toProductEventLine = (
	event: ProductEventInput,
	nowMs: number,
	serviceName: ProductEventServiceName = "maple-api",
): ProductEventLine => {
	const attributes = sanitizeAttributes(event.attributes)
	const hasGroup = event.groupId !== undefined && event.groupId.length > 0
	// The gateway ignores an account property without an account; it is left off the line instead.
	const groupSetOnce = hasGroup ? sanitizeAttributes(event.groupSetOnce) : undefined
	return {
		name: Str.slice(0, MAX_NAME_LENGTH)(event.name),
		timestamp: DateTime.formatIso(DateTime.makeUnsafe(event.timestamp ?? nowMs)),
		source: "server",
		service_name: serviceName,
		...(event.userId !== undefined && event.userId.length > 0 ? { user_id: event.userId } : undefined),
		...(hasGroup ? { group_id: event.groupId } : undefined),
		...Option.match(Option.fromUndefinedOr(attributes), {
			onNone: () => undefined,
			onSome: (attributes) => ({ attributes }),
		}),
		...Option.match(Option.fromUndefinedOr(groupSetOnce), {
			onNone: () => undefined,
			onSome: (groupSetOnce) => ({ group_set_once: groupSetOnce }),
		}),
	}
}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

const toError = (message: string) => (cause: unknown) =>
	new ProductEventsError({
		message: cause instanceof Error ? `${message}: ${cause.message}` : message,
		cause,
	})

const isRetryable = (error: ProductEventsError) =>
	// Network failures, timeouts and 5xx/429 retry once; a 4xx is our bug and
	// retrying it is noise.
	error.status === undefined || error.status >= 500 || error.status === 429

/**
 * The deployment environment goes first so the 32-attribute cap can never drop it, and a
 * caller's own `environment` cannot override it.
 */
const withEnvironment = (event: ProductEventInput, environment: string | undefined): ProductEventInput =>
	environment === undefined
		? event
		: {
				...event,
				attributes: {
					environment,
					...Rec.filter(event.attributes ?? {}, (_, key) => key !== "environment"),
				},
			}

export const makeProductEvents = (options: {
	readonly httpClient: HttpClient.HttpClient
	readonly endpoint: string
	readonly ingestKey: string | undefined
	/** `MAPLE_ENVIRONMENT`, stamped on every event so dev and preview rows can be told apart. */
	readonly environment?: string | undefined
	readonly serviceName?: ProductEventServiceName | undefined
}): ProductEventsApi => {
	const url = `${trimTrailingSlash(options.endpoint)}${PRODUCT_EVENTS_PATH}`
	const ingestKey = options.ingestKey

	/** One request, one NDJSON line per event; `label` names them in errors. */
	const post = (
		lines: ReadonlyArray<ProductEventLine>,
		label: string,
	): Effect.Effect<void, ProductEventsError> =>
		Effect.gen(function* () {
			const encoded = yield* Effect.forEach(lines, (line) =>
				encodeJson(line).pipe(Effect.mapError(toError("Product event could not be encoded"))),
			)
			const request = HttpClientRequest.post(url, {
				headers: { Authorization: `Bearer ${ingestKey}` },
			}).pipe(HttpClientRequest.bodyText(`${Arr.join(encoded, "\n")}\n`, "application/x-ndjson"))
			const response = yield* options.httpClient
				.execute(request)
				.pipe(Effect.mapError(toError("Product event request failed")))
			yield* Effect.annotateCurrentSpan({ "http.response.status_code": response.status })
			if (response.status < 200 || response.status >= 300) {
				return yield* new ProductEventsError({
					message: `Ingest gateway answered ${response.status} for ${label}`,
					status: response.status,
				})
			}
		}).pipe(
			Effect.timeoutOrElse({
				duration: REQUEST_TIMEOUT,
				orElse: () =>
					new ProductEventsError({ message: `Product event request timed out (${label})` }),
			}),
		)

	const send = Effect.fnUntraced(function* (events: ReadonlyArray<ProductEventInput>) {
		const label = Arr.join(Arr.dedupe(Arr.map(events, (event) => event.name)), ",")
		// `maple.product_events.*`, not `maple.product_event.*`: a span carrying
		// `maple.product_event.name` is itself projected into `product_events`
		// (`Source='trace'`, see `product-event-attributes.ts`), which duplicated
		// every server event as an unidentified trace row.
		yield* Effect.annotateCurrentSpan({
			"maple.product_events.event": label,
			"maple.product_events.count": events.length,
			"maple.product_events.enabled": ingestKey !== undefined,
		})
		if (events.length === 0) return
		if (ingestKey === undefined) {
			yield* Effect.logDebug("Product event dropped: no ingest key configured").pipe(
				Effect.annotateLogs({ event: label }),
			)
			return
		}
		const now = yield* Clock.currentTimeMillis
		const lines = Arr.map(events, (event) =>
			toProductEventLine(withEnvironment(event, options.environment), now, options.serviceName),
		)
		yield* post(lines, label).pipe(
			Effect.retry({ times: RETRIES, while: isRetryable }),
			// TOTAL budget, on top of the per-attempt timeout inside `post`.
			// A timeout carries no `status`, so `isRetryable` treats it as
			// retryable and an unreachable gateway would otherwise cost a caller
			// two full timeouts back to back. `track` runs inline for the webhook
			// receivers, so the ceiling has to be the one an inline caller can
			// actually afford, not twice it.
			Effect.timeoutOrElse({
				duration: REQUEST_TIMEOUT,
				orElse: () => new ProductEventsError({ message: `Product event gave up (${label})` }),
			}),
			Effect.catchCauseFilter(nonInterruptCause, (cause) =>
				Effect.logDebug("Product event dropped").pipe(
					Effect.annotateLogs({ event: label, cause: String(cause) }),
					Effect.tap(() => Effect.annotateCurrentSpan({ "maple.product_events.dropped": true })),
				),
			),
		)
	})

	const track = Effect.fn("ProductEvents.track")((event: ProductEventInput) => send([event]))
	const trackAll = Effect.fn("ProductEvents.trackAll")((events: ReadonlyArray<ProductEventInput>) =>
		send(events),
	)

	return { track, trackAll, enabled: ingestKey !== undefined }
}

const makeService = (serviceName: ProductEventServiceName) =>
	Effect.gen(function* () {
		const env = yield* Env
		const productEventsKey = yield* ProductEventsIngestKey
		const httpClient = yield* HttpClient.HttpClient
		const ingestKey = Option.getOrUndefined(Option.orElse(productEventsKey, () => env.MAPLE_INGEST_KEY))
		const endpoint = Option.getOrElse(env.MAPLE_ENDPOINT, () => env.MAPLE_INGEST_PUBLIC_URL)
		return makeProductEvents({
			httpClient,
			endpoint,
			ingestKey: Option.getOrUndefined(Option.map(Option.fromUndefinedOr(ingestKey), Redacted.value)),
			environment: env.MAPLE_ENVIRONMENT,
			serviceName,
		})
	})

export class ProductEventsService extends Context.Service<ProductEventsService, ProductEventsApi>()(
	"@maple/backend/services/product-events/ProductEventsService",
	{ make: makeService("maple-api") },
) {
	/** Emitting as the given Worker; `layer` is the api's. */
	static readonly layerFor = (serviceName: ProductEventServiceName) =>
		Layer.effect(this, makeService(serviceName)).pipe(Layer.provide(FetchHttpClient.layer))
	static readonly layer = this.layerFor("maple-api")
	/** Drop everything — for tests and non-HTTP entrypoints that never emit. */
	static readonly noop = Layer.succeed(this, {
		track: () => Effect.void,
		trackAll: () => Effect.void,
		enabled: false,
	})
}

import {
	Context,
	Duration,
	Effect,
	Layer,
	Option,
	Redacted,
	Schema,
	String as Str,
	Array as Arr,
} from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import {
	InternalScrapeTargetList,
	type InternalScrapeTarget,
	type ScrapeResultReport,
} from "@maple/domain/http/scraper-internal"
import { UptimeCheckReportList, UptimeProbeTarget, type UptimeCheckReport } from "@maple/domain/uptime"
import { ScraperEnv } from "./Env"
import { executeAttempt, isTransientStatus, TRANSIENT_RETRY } from "./retry"

export class ApiRequestError extends Schema.TaggedError<ApiRequestError>()("@maple/scraper/ApiRequestError", {
	message: Schema.String,
	status: Schema.NullOr(Schema.Number),
}) {}

export interface ApiClientApi {
	/**
	 * Enabled scrape targets from `/api/internal/scrape-targets`, each carrying
	 * the URL to fetch and its decrypted auth headers (see {@link InternalScrapeTarget}).
	 */
	readonly listTargets: Effect.Effect<ReadonlyArray<InternalScrapeTarget>, ApiRequestError>
	/** Report scrape outcomes to `/api/internal/scrape-results`. */
	readonly reportResults: (
		results: ReadonlyArray<ScrapeResultReport>,
	) => Effect.Effect<void, ApiRequestError>
	/** Enabled HTTP, TCP and DNS uptime monitors from `/api/internal/uptime-targets`. */
	readonly listUptimeTargets: Effect.Effect<ReadonlyArray<UptimeProbeTarget>, ApiRequestError>
	/** Report uptime check outcomes to `/api/internal/uptime-results`. */
	readonly reportUptimeResults: (
		results: ReadonlyArray<UptimeCheckReport>,
	) => Effect.Effect<void, ApiRequestError>
}

const encodeUptimeReports = Schema.encodeSync(UptimeCheckReportList)
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

/**
 * The in-request retry covers an explicit refusal only: a timeout may follow a batch that landed.
 * The batch reporter retries a transiently failed batch, so a batch can land twice. It can also
 * be dropped: the reporter's buffer is bounded and its shutdown flush is timed.
 */
const isRefusal = (status: number | null): boolean => status === 429 || status === 503

const decodeUptimeTarget = Schema.decodeUnknownEffect(UptimeProbeTarget)
const decodeTargetId = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }))

export class ApiClient extends Context.Service<ApiClient, ApiClientApi>()("@maple/scraper/ApiClient", {
	make: Effect.gen(function* () {
		const env = yield* ScraperEnv
		const client = yield* HttpClient.HttpClient

		const authHeaders = {
			authorization: `Bearer ${Redacted.value(env.SD_INTERNAL_TOKEN)}`,
		}

		// Bound every API round-trip. `FetchHttpClient` sets no timeout, so a
		// stalled Worker (e.g. an oversized scrape-results POST) would otherwise
		// hang for minutes; cap it so a flush fails fast and re-buffers instead.
		const REQUEST_TIMEOUT = Duration.seconds(30)

		const transportError = (error: { readonly message: string }) =>
			new ApiRequestError({ message: `Maple API unreachable: ${error.message}`, status: null })

		// One round-trip to the body text, retried while `retryable` says the failure is transient.
		const roundTrip = (
			request: HttpClientRequest.HttpClientRequest,
			label: string,
			retryable: (status: number | null) => boolean,
		) =>
			Effect.gen(function* () {
				const { status, text } = yield* executeAttempt(
					client,
					request,
					{ peerService: "maple-api", timeout: REQUEST_TIMEOUT },
					(response) =>
						response.text.pipe(
							Effect.timeout(REQUEST_TIMEOUT),
							Effect.map((text) => ({ status: response.status, text })),
						),
				).pipe(Effect.mapError(transportError))
				if (status < 200 || status >= 300) {
					return yield* new ApiRequestError({
						message: `${label} returned HTTP ${status}: ${Str.slice(0, 200)(text)}`,
						status,
					})
				}
				return text
			}).pipe(Effect.retry({ schedule: TRANSIENT_RETRY, while: (error) => retryable(error.status) }))

		// GET a list endpoint and decode it, retried on any transient failure.
		const getList = <A>(label: string, schema: Schema.Decoder<A>) =>
			Effect.gen(function* () {
				const decode = Schema.decodeUnknownEffect(schema)
				const request = HttpClientRequest.get(`${env.MAPLE_API_URL}/api/internal/${label}`, {
					headers: authHeaders,
				})
				const text = yield* roundTrip(request, label, isTransientStatus)
				const json = yield* decodeJson(text).pipe(
					Effect.mapError(
						() =>
							new ApiRequestError({ message: `${label} returned invalid JSON`, status: null }),
					),
				)
				return yield* decode(json).pipe(
					Effect.mapError(
						(error) =>
							new ApiRequestError({
								message: `${label} payload mismatch: ${error.message}`,
								status: null,
							}),
					),
				)
			})

		const postJson = (label: string, payload: unknown) =>
			encodeJson(payload).pipe(
				Effect.mapError(
					(error) =>
						new ApiRequestError({
							message: `${label} body not encodable: ${error.message}`,
							status: null,
						}),
				),
				Effect.flatMap((body) =>
					roundTrip(
						HttpClientRequest.post(`${env.MAPLE_API_URL}/api/internal/${label}`, {
							headers: authHeaders,
						}).pipe(HttpClientRequest.bodyText(body, "application/json")),
						label,
						isRefusal,
					),
				),
			)

		const listTargets = getList("scrape-targets", InternalScrapeTargetList).pipe(
			Effect.withSpan("ApiClient.listTargets"),
		)

		// Decoded one by one: a monitor this build cannot run yet (a kind the API shipped first) is
		// skipped, not a failed refresh that would freeze every other monitor's config.
		const listUptimeTargets = getList("uptime-targets", Schema.Array(Schema.Unknown)).pipe(
			Effect.flatMap((rows) =>
				Effect.forEach(rows, (row) =>
					decodeUptimeTarget(row).pipe(
						Effect.map((target) => [target]),
						// The id and a fixed reason only: a decode error can quote the row, its headers included.
						Effect.catchTag("SchemaError", () =>
							Effect.logWarning("Skipping an uptime monitor this scraper cannot run").pipe(
								Effect.annotateLogs({
									"maple.uptime.monitor_id": Option.match(decodeTargetId(row), {
										onNone: () => "unknown",
										onSome: (target) => target.id,
									}),
									reason: "The target does not match the shape or size limits this scraper runs",
								}),
								Effect.as([]),
							),
						),
					),
				),
			),
			Effect.map((nested) => Arr.flatten(nested)),
			Effect.withSpan("ApiClient.listUptimeTargets"),
		)

		// Untraced: the batch reporter retries these and owns the span around the retry.
		const reportUptimeResults = Effect.fnUntraced(function* (results: ReadonlyArray<UptimeCheckReport>) {
			if (results.length === 0) return
			yield* postJson("uptime-results", encodeUptimeReports(results))
		})

		const reportResults = Effect.fnUntraced(function* (results: ReadonlyArray<ScrapeResultReport>) {
			if (results.length === 0) return
			yield* postJson("scrape-results", results)
		})

		return { listTargets, reportResults, listUptimeTargets, reportUptimeResults } satisfies ApiClientApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}

import * as ClickHouseHttp from "@maple-dev/effect-clickhouse-http"
import { FetchHttpClient, HttpClient, HttpClientRequest, type HttpClientError } from "effect/http"
import {
	Context,
	Effect,
	Layer,
	Option,
	Order,
	Redacted,
	Ref,
	Result,
	Schema,
	Stream,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { Base64 } from "effect/encoding"
import {
	WarehouseConfigError,
	WarehouseDataScopeError,
	WarehouseUpstreamError,
	type TenantContext,
} from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import {
	BackendDialect,
	makeWarehouseExecutor,
	WarehouseResponseLimitError,
	WarehouseDriverError,
	warehouseHttpClient,
	type ClickHouseProtocolBackendConfig,
	type ExecutionTenant,
	type ResolvedWarehouseConfig,
	type RoutePurpose,
	type RouteScope,
	type SqlQueryOptions,
	type TinybirdBackendConfig,
	type WarehouseExecutorDeps,
	type WarehouseQueryServiceApi,
	type WarehouseRawRouteError,
	type WarehouseResponseLimits,
	type WarehouseRoute,
	type WarehouseSqlClient,
	type WarehouseTrustedRouteError,
} from "@maple/query-engine/execution"
import { WarehouseExecutor } from "@maple/query-engine/observability"
import { Env, orgScopedReadsApply } from "@maple/backend/platform/Env"
import {
	OrgClickHouseSettingsService,
	resolveClickHouseAccessHeaders,
} from "@maple/backend/services/org/OrgClickHouseSettingsService"
import { TinybirdOrgTokenService } from "@maple/backend/services/integrations/TinybirdOrgTokenService"
import { RetentionService } from "@maple/backend/services/retention/RetentionService"
import { effectiveDataScope, rowFilterFor, SCOPED_DATASOURCES, type ScopedRead } from "./data-scope"
import {
	datasourcesMentionedIn,
	listTrustedReadDatasourceNames,
	withoutStringLiterals,
} from "./warehouse-catalog"

// WarehouseQueryService — the API's managed-warehouse executor.
//
// The execution logic (SQL run, retry, error mapping, client cache, OrgId
// scoping, span instrumentation) lives in `@maple/query-engine/execution`. This
// file is the host-app wiring: it constructs the actual ClickHouse / Tinybird
// drivers — both on Effect's `HttpClient`, the ClickHouse one through
// `@maple-dev/effect-clickhouse-http` — and resolves the per-org upstream config
// from the DB + env, injecting both into `makeWarehouseExecutor`.
//
// A driver's whole job at this seam is to turn its transport's failures into
// `WarehouseDriverError` with the structure the classifier reads: HTTP status,
// ClickHouse code/type, and a `reason` saying whether the database answered at
// all. Response limits keep their own identity so they never enter the retry loop.

export type { WarehouseQueryServiceApi, SqlQueryOptions }

// `rowBytes` is the native client's per-row ceiling (16 MiB unless a caller
// sets one). Raw SQL caps total bytes at 5 MB, so only a trusted query can
// reach it; it keeps the `bytes` kind but must not be described as the total.
const responseLimitError = (kind: "rows" | "bytes" | "rowBytes", limit: number) =>
	new WarehouseResponseLimitError({
		kind: kind === "rows" ? "rows" : "bytes",
		message:
			kind === "rowBytes"
				? `A single result row exceeded ${limit} encoded bytes`
				: `Raw SQL results may contain at most ${limit} ${kind === "rows" ? "rows" : "encoded bytes"}`,
	})

const READONLY_PROFILE_SETTING_RE = /Cannot modify '([^']+)' setting in readonly mode/
const READONLY_1_PROFILE_MESSAGE =
	"This ClickHouse account's profile is readonly=1; use readonly=2 (see docs)"

const MIN_REDACTED_SECRET_LENGTH = 4

const makeClickHouseSecretRedactor = (
	config: ClickHouseProtocolBackendConfig,
): ((text: string) => string) => {
	const rawSecrets: Array<string> = []
	if (config.password.length > 0) {
		rawSecrets.push(config.password)
		rawSecrets.push(Base64.encode(`${config.username}:${config.password}`))
	}
	if (config.headers !== undefined) {
		for (const value of Rec.values(config.headers)) {
			if (value.length > 0) rawSecrets.push(value)
		}
	}
	const secrets = Arr.sort(
		Arr.dedupe(Arr.filter(rawSecrets, (secret) => secret.length >= MIN_REDACTED_SECRET_LENGTH)),
		Order.mapInput(Order.Number, (secret: string) => -secret.length),
	)
	if (secrets.length === 0) return (text) => text
	return (text) =>
		Arr.reduce(secrets, text, (acc, secret) =>
			Str.includes(secret)(acc) ? Arr.join(Str.split(secret)(acc), "[redacted]") : acc,
		)
}

const clickHouseDriverError = (
	error: ClickHouseHttp.ClickHouseError,
	redact: (text: string) => string,
): WarehouseDriverError | WarehouseResponseLimitError => {
	switch (error._tag) {
		case "@effect-clickhouse-http/LimitError":
			return responseLimitError(error.kind, error.limit)
		case "@effect-clickhouse-http/ServerError": {
			const settingMatch = error.code === "164" ? READONLY_PROFILE_SETTING_RE.exec(error.message) : null
			if (settingMatch !== null && settingMatch[1] !== "readonly") {
				const redactedMessage = redact(error.message)
				return new WarehouseDriverError({
					reason: "config",
					status: error.status,
					message: READONLY_1_PROFILE_MESSAGE,
					code: "164",
					...(error.type === undefined ? undefined : { type: error.type }),
					cause: redactedMessage === error.message ? error : redactedMessage,
				})
			}
			const message = redact(error.message)
			return new WarehouseDriverError({
				reason: "server",
				status: error.status,
				message,
				...(error.code === undefined ? undefined : { code: error.code }),
				...(error.type === undefined ? undefined : { type: error.type }),
				cause: message === error.message ? error : message,
			})
		}
		case "@effect-clickhouse-http/TransportError": {
			const message = redact(error.message)
			return new WarehouseDriverError({
				reason: "transport",
				message,
				cause: message === error.message ? error : message,
			})
		}
		case "@effect-clickhouse-http/ProtocolError": {
			const message = redact(error.message)
			return new WarehouseDriverError({
				reason: "protocol",
				status: error.status,
				message,
				cause: message === error.message ? error : message,
			})
		}
		// A ClickHouse-protocol endpoint answering a query with a redirect is never
		// legitimate, and a BYO cluster's URL is validated when saved, not when
		// used — so a target that passed validation can still answer a query with
		// a 307 into the internal network. The client refuses to follow it; here
		// that is a configuration failure, and the `Location` stays on the cause.
		case "@effect-clickhouse-http/RedirectError": {
			const message = redact(error.message)
			return new WarehouseDriverError({
				reason: "config",
				status: error.status,
				message,
				cause: message === error.message ? error : message,
			})
		}
		case "@effect-clickhouse-http/ConfigError": {
			const message = redact(error.message)
			return new WarehouseDriverError({
				reason: "config",
				message,
				cause: message === error.message ? error : message,
			})
		}
	}
}

const clickHouseSessionSettings = (kind: ClickHouseProtocolBackendConfig["kind"]) => {
	const dialect = BackendDialect[kind]
	return {
		...(dialect.unquote64BitIntegers ? { output_format_json_quote_64bit_integers: 0 } : undefined),
		...(dialect.pinSessionTimezoneUtc ? { session_timezone: "UTC" } : undefined),
		// Sent as an HTTP URL parameter so ClickHouse's HTTPHandler installs its
		// disconnect callback before parsing SQL. Paired with `readonly=2` on compiled
		// reads (or `readonly=1` on raw SQL) so inline `SETTINGS` remain allowed.
		...(dialect.cancelOnClientClose ? { cancel_http_readonly_queries_on_client_close: 1 } : undefined),
	}
}

/** An account whose profile is already `readonly=2` refuses any change to `readonly`, a repeat included. */
const refusesReadOnlyChange = (error: ClickHouseHttp.ClickHouseError): boolean =>
	error._tag === "@effect-clickhouse-http/ServerError" &&
	error.code === "164" &&
	/Cannot modify 'readonly'/.test(error.message)

/**
 * Whether the account's own profile is `readonly=2`, asked with no setting of Maple's. A
 * statement that sets `readonly` itself draws the same refusal, so the refusal alone must
 * never be what drops Maple's `readonly=1`.
 */
const profileForbidsWrites = (client: ClickHouseHttp.Client) =>
	client
		.query({
			sql: "SELECT toString(getSetting('readonly')) AS readonly",
			limits: { maxRows: 1, maxBytes: 4_096 },
		})
		.pipe(
			Effect.map(({ data }) => Arr.some(data, (row) => row["readonly"] === "2")),
			// An unanswered question is not a yes: the caller then reports the original refusal.
			Effect.orElseSucceed(() => false),
		)

const createClickHouseSqlClient = (
	config: ClickHouseProtocolBackendConfig,
): Effect.Effect<WarehouseSqlClient, WarehouseDriverError, HttpClient.HttpClient> => {
	const redact = makeClickHouseSecretRedactor(config)
	return ClickHouseHttp.make({
		url: config.url,
		username: config.username,
		password: Redacted.make(config.password),
		database: config.database,
		headers: Rec.map(config.headers ?? {}, (value) => Redacted.make(value)),
		// Sent as per-query URL params, so the compiled SQL text (and its fingerprint)
		// is untouched. See `BackendDialect` for why each one is there.
		settings: clickHouseSessionSettings(config.kind),
	}).pipe(
		Effect.mapError((error) => {
			const message = redact(error.message)
			return new WarehouseDriverError({
				reason: "config",
				message,
				cause: message === error.message ? error : message,
			})
		}),
		Effect.zipWith(Ref.make(false), (client, profileIsReadOnly): WarehouseSqlClient => ({
			// `wireFormat: "out-of-band"` for every ClickHouse-protocol backend: the
			// executor has already stripped any FORMAT clause and the client appends
			// its own.
			// Trusted queries pass no limits, so the client's 16 MiB `maxRowBytes`
			// default still applies: it bounds the buffer a single unfinished row can
			// take and is far above anything a Maple query returns.
			sql: (statement, options) => {
				const run = (settings?: Readonly<Record<string, number>>) =>
					client.query({
						sql: statement.text,
						...(options?.responseLimits ? { limits: options.responseLimits } : undefined),
						...(settings === undefined ? undefined : { settings }),
					})
				const limits = options?.readOnly?.settings
				const cancelOnClientClose = BackendDialect[config.kind].cancelOnClientClose
				const runWithReadOnly = (
					readOnlyLevel: 1 | 2,
					baseSettings?: Readonly<Record<string, number>>,
				) =>
					Effect.flatMap(Ref.get(profileIsReadOnly), (known) =>
						known
							? run(baseSettings)
							: run({ ...baseSettings, readonly: readOnlyLevel }).pipe(
									Effect.catchIf(refusesReadOnlyChange, (error) =>
										Effect.flatMap(profileForbidsWrites(client), (forbids) =>
											forbids
												? Effect.andThen(
														Ref.set(profileIsReadOnly, true),
														run(baseSettings),
													)
												: Effect.fail(error),
										),
									),
								),
					)
				const query =
					limits !== undefined
						? runWithReadOnly(1, limits)
						: cancelOnClientClose
							? runWithReadOnly(2)
							: run()
				return query.pipe(
					Effect.mapBoth({
						onSuccess: ({ data, responseBytes }) => ({ data, responseBytes }),
						onFailure: (error) => clickHouseDriverError(error, redact),
					}),
				)
			},
			insert: () =>
				// ClickHouse is READ-ONLY for Maple: the managed CLICKHOUSE_URL endpoint is
				// a query gateway that rejects inserts ("Only SELECT or DESCRIBE queries are
				// supported. Got: InsertQuery"), and a BYO org override is a read concern.
				// All ingest goes to Tinybird's Events API (the `ingest` route in
				// `resolveRoute`), so this must never be reached: fail loudly instead of silently 500'ing.
				Effect.fail(
					new WarehouseDriverError({
						reason: "config",
						message: "ClickHouse is read-only for Maple — ingest must use Tinybird",
					}),
				),
		})),
	)
}

// Tinybird's `/v0/sql` speaks plain HTTP: POST the SQL as text with a bearer
// token, get `{ data: [...] }` back (this backend's dialect is `wireFormat:
// "in-statement"`, so the executor has already put `FORMAT JSON` on the
// statement). Errors come as `{ error: "..." }` with an HTTP status.
const parseJsonUnknown = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown))
// BOUNDARY: untrusted JSON wire rows from Tinybird; callers decode fields with Effect Schema.
const isPlainRow = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Arr.isArray(value)
// BOUNDARY: validates `{ data: Row[] }` without walking or cloning every column of every row.
const isPlainRowArray = (value: unknown): value is ReadonlyArray<Record<string, unknown>> => {
	if (!Arr.isArray(value)) return false
	for (let i = 0; i < value.length; i++) {
		if (!isPlainRow(value[i])) return false
	}
	return true
}
const TinybirdErrorBody = Schema.Struct({ error: Schema.String })
const decodeTinybirdErrorBody = Schema.decodeUnknownOption(Schema.fromJsonString(TinybirdErrorBody))
const encodeEventRow = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const TINYBIRD_ERROR_BODY_BYTES = 16 * 1024

const tinybirdTransportError = (error: HttpClientError.HttpClientError) =>
	new WarehouseDriverError({
		reason: "transport",
		message: "Tinybird HTTP transport failed",
		// Never retain the request: its Authorization header is the org token.
		cause: "cause" in error.reason ? error.reason.cause : error.reason._tag,
	})

/**
 * Decode a response body chunk-by-chunk, failing as soon as raw bytes exceed
 * `maxBytes`. Counts network bytes before decoding and streams into string
 * parts so we avoid both buffering oversized payloads and merging a full copy.
 */
const readBody = <E, E2>(
	body: Stream.Stream<Uint8Array, E>,
	maxBytes: number | undefined,
	onLimit: (maxBytes: number) => E2,
): Effect.Effect<{ readonly text: string; readonly bytes: number }, E | E2> =>
	Effect.suspend(() => {
		const decoder = new TextDecoder("utf-8")
		return body.pipe(
			Stream.runFoldEffect(
				() => ({ parts: [] as Array<string>, total: 0 }),
				(acc, chunk): Effect.Effect<{ parts: Array<string>; total: number }, E2> => {
					const total = acc.total + chunk.byteLength
					if (maxBytes !== undefined && total > maxBytes) return Effect.fail(onLimit(maxBytes))
					if (chunk.byteLength > 0) {
						acc.parts.push(decoder.decode(chunk, { stream: true }))
					}
					return Effect.succeed({ parts: acc.parts, total })
				},
			),
			Effect.map(({ parts, total }) => {
				const tail = decoder.decode()
				if (tail.length > 0) parts.push(tail)
				return { text: Arr.join(parts, ""), bytes: total }
			}),
		)
	})

/**
 * Buffer at most `maxBytes` of a body and stop pulling; closing the request
 * scope discards the rest. For error bodies, where a truncated message still
 * classifies and an absent one does not.
 */
const readBodyPrefix = <E>(body: Stream.Stream<Uint8Array, E>, maxBytes: number): Effect.Effect<string, E> =>
	Effect.suspend(() => {
		let remaining = maxBytes
		return body.pipe(
			Stream.map((chunk) => {
				const part = chunk.subarray(0, remaining)
				remaining -= part.length
				return part
			}),
			Stream.takeUntil(() => remaining === 0),
			Stream.runCollect,
			Effect.map((parts) => {
				const bytes = new Uint8Array(maxBytes - remaining)
				let offset = 0
				for (const part of parts) {
					bytes.set(part, offset)
					offset += part.length
				}
				return new TextDecoder().decode(bytes)
			}),
		)
	})

const createTinybirdSqlClient = (
	config: TinybirdBackendConfig,
): Effect.Effect<WarehouseSqlClient, never, HttpClient.HttpClient> =>
	Effect.map(HttpClient.HttpClient, (http): WarehouseSqlClient => {
		const base = Str.replace(/\/$/, "")(config.host)
		const token = Redacted.make(config.token)
		const bodyOf = (response: {
			readonly stream: Stream.Stream<Uint8Array, HttpClientError.HttpClientError>
		}) =>
			response.stream.pipe(
				Stream.catchTag("HttpClientError", (error) =>
					error.reason._tag === "EmptyBodyError"
						? Stream.empty
						: Stream.fail(tinybirdTransportError(error)),
				),
			)
		// Mirrors the SDK's rendering: the JSON `error` field when there is one,
		// otherwise the status and a bounded slice of whatever the body was.
		const serverError = (status: number, body: string) =>
			new WarehouseDriverError({
				reason: "server",
				status,
				message: Option.getOrElse(
					Option.map(decodeTinybirdErrorBody(body), (decoded) => decoded.error),
					() =>
						body
							? `Request failed with status ${status}: ${Str.slice(0, 500)(body)}`
							: `Request failed with status ${status}`,
				),
				cause: body,
			})
		const send = (request: HttpClientRequest.HttpClientRequest) =>
			Effect.gen(function* () {
				const response = yield* HttpClient.withScope(http)
					.execute(HttpClientRequest.bearerToken(request, token))
					.pipe(Effect.mapError(tinybirdTransportError))
				if (response.status >= 200 && response.status < 300) return response
				// Keep the first 16 KiB of an error body: the classifier's message rules
				// still see it, and the rest is discarded with the request scope.
				const body = yield* readBodyPrefix(bodyOf(response), TINYBIRD_ERROR_BODY_BYTES).pipe(
					Effect.orElseSucceed(() => ""),
				)
				return yield* serverError(response.status, body)
			})
		return {
			sql: (statement, options) =>
				Effect.scoped(
					Effect.gen(function* () {
						const limits: WarehouseResponseLimits | undefined = options?.responseLimits
						const response = yield* send(
							HttpClientRequest.post(`${base}/v0/sql`).pipe(
								HttpClientRequest.bodyText(statement.text, "text/plain"),
							),
						)
						const { text: body, bytes: responseBytes } = yield* readBody(
							bodyOf(response),
							limits?.maxBytes,
							(maxBytes) => responseLimitError("bytes", maxBytes),
						)
						// A 2xx with an empty body is how zero rows can come back; it is a
						// result, not a decode failure.
						if (Str.trim(body) === "") return { data: [], responseBytes }
						const parsed = parseJsonUnknown(body)
						if (
							Result.isFailure(parsed) ||
							!isPlainRow(parsed.success) ||
							!isPlainRowArray(parsed.success.data)
						) {
							return yield* new WarehouseDriverError({
								reason: "protocol",
								status: response.status,
								message: "Tinybird returned a response that is not a JSON result set",
								cause: Result.isFailure(parsed)
									? parsed.failure
									: "Invalid Tinybird result envelope",
							})
						}
						const data = parsed.success.data
						if (limits !== undefined && data.length > limits.maxRows)
							return yield* responseLimitError("rows", limits.maxRows)
						return { data, responseBytes }
					}),
				),
			insert: (datasource, rows, options) =>
				rows.length === 0
					? Effect.void
					: Effect.scoped(
							Effect.asVoid(
								send(
									HttpClientRequest.post(`${base}/v0/events`).pipe(
										HttpClientRequest.setUrlParams({
											name: datasource,
											wait: options?.durable === true ? "true" : "false",
										}),
										HttpClientRequest.bodyText(
											Arr.join(
												Arr.map(rows, (row) => encodeEventRow(row)),
												"\n",
											),
											"application/x-ndjson",
										),
									),
								),
							),
						),
		}
	})

// Driver selection follows `BackendDialect[kind].driver`: the `tinybird` kind is
// the only one on the Events/SQL API; every ClickHouse-protocol kind (gateway,
// BYO/vanilla CH, chdb) uses the ClickHouse HTTP client.
const createClient = (
	config: ResolvedWarehouseConfig,
): Effect.Effect<WarehouseSqlClient, WarehouseDriverError, HttpClient.HttpClient> =>
	config.kind === "tinybird" ? createTinybirdSqlClient(config) : createClickHouseSqlClient(config)

/** Builds the SQL client for a resolved route. Tests and evals provide a fake driver here. */
export class WarehouseSqlClientFactory extends Context.Reference<typeof createClient>(
	"@maple/backend/services/warehouse/WarehouseSqlClientFactory",
	{ defaultValue: () => createClient },
) {}

export class WarehouseQueryService extends Context.Service<WarehouseQueryService, WarehouseQueryServiceApi>()(
	"@maple/backend/lib/WarehouseQueryService",
	{
		make: Effect.gen(function* () {
			// Captured once: every driver the executor builds runs on this client.
			// `executeSql` is the database span; the drivers' round-trips add none.
			const baseHttp = yield* HttpClient.HttpClient
			const http = warehouseHttpClient(baseHttp)
			const env = yield* Env
			const orgClickHouseSettings = yield* OrgClickHouseSettingsService
			const orgTokens = yield* TinybirdOrgTokenService
			const retention = yield* RetentionService
			const sqlClientFactory = yield* WarehouseSqlClientFactory

			// The managed (env-level) READ upstream: the Tinybird CH-gateway or vanilla
			// ClickHouse when CLICKHOUSE_URL is set, otherwise the managed Tinybird SDK.
			const resolveManagedConfig = Effect.fn("WarehouseQueryService.resolveManagedConfig")(
				function* () {
					if (Option.isSome(env.CLICKHOUSE_URL)) {
						const configuredUrl = env.CLICKHOUSE_URL.value
						const clickhouseUrl = yield* Effect.try({
							try: () => new URL(configuredUrl),
							catch: () =>
								new WarehouseConfigError({
									pipeName: "resolveManagedConfig",
									message: "CLICKHOUSE_URL is invalid",
								}),
						})
						if (clickhouseUrl.username.length > 0 || clickhouseUrl.password.length > 0) {
							return yield* new WarehouseConfigError({
								pipeName: "resolveManagedConfig",
								message: "CLICKHOUSE_URL must not contain embedded credentials",
							})
						}
						yield* Effect.annotateCurrentSpan("db.client", "clickhouse")
						const kind =
							env.CLICKHOUSE_PROVIDER === "tinybird"
								? ("tinybird-gateway" as const)
								: ("clickhouse" as const)
						return {
							config: {
								kind,
								url: Str.replace(/\/$/, "")(clickhouseUrl.toString()),
								username: env.CLICKHOUSE_USER,
								password: Option.match(env.CLICKHOUSE_PASSWORD, {
									onNone: () =>
										kind === "tinybird-gateway" ? Redacted.value(env.TINYBIRD_TOKEN) : "",
									onSome: Redacted.value,
								}),
								database: env.CLICKHOUSE_DATABASE,
								...Option.match(
									Option.all([
										env.CLICKHOUSE_ACCESS_CLIENT_ID,
										env.CLICKHOUSE_ACCESS_CLIENT_SECRET,
									]),
									{
										onNone: () => ({}),
										onSome: ([id, secret]) => ({
											headers: {
												"CF-Access-Client-Id": id,
												"CF-Access-Client-Secret": Redacted.value(secret),
											},
										}),
									},
								),
							},
							clientCacheKey: "read:managed",
						}
					}

					yield* Effect.annotateCurrentSpan("db.client", "tinybird-sdk")
					return {
						config: {
							kind: "tinybird" as const,
							host: env.TINYBIRD_HOST,
							token: Redacted.value(env.TINYBIRD_TOKEN),
						},
						clientCacheKey: "read:managed",
					}
				},
			)

			// Namespace-limited reads (`data-scope.ts`): through an org token whose row filters keep
			// each datasource to the namespaces, or refused.

			const everyDatasource = listTrustedReadDatasourceNames()

			const outsideScope = (label: string, message: string) =>
				new WarehouseDataScopeError({ pipeName: label, message })

			/**
			 * The row filter of every datasource a read limited to `namespaces` may touch. A compiled
			 * statement that names one it cannot keep to them fails here, with a reason, rather than
			 * at the database; caller SQL gets a token that leaves those out.
			 */
			const limitedRowFilters = (
				namespaces: ReadonlyArray<string>,
				label: string,
				statement: string | undefined,
			): Effect.Effect<ReadonlyMap<string, string>, WarehouseDataScopeError> => {
				const read: ScopedRead = statement === undefined ? "caller-sql" : "compiled"
				const named =
					statement === undefined
						? []
						: datasourcesMentionedIn(withoutStringLiterals(statement), everyDatasource)
				const filterOf = (name: string) =>
					Option.map(rowFilterFor(name, namespaces, read), (filter) => [name, filter] as const)
				const unreadable = Arr.filter(named, (name) => Option.isNone(filterOf(name)))
				if (unreadable.length > 0) {
					return Effect.fail(
						outsideScope(
							label,
							`Your role is limited to some namespaces, and ${Arr.join(unreadable, ", ")} cannot be limited to them.`,
						),
					)
				}
				const wanted = named.length === 0 ? Arr.fromIterable(SCOPED_DATASOURCES.keys()) : named
				return Effect.succeed(new Map(Arr.getSomes(Arr.map(wanted, filterOf))))
			}

			/**
			 * The route of a read limited to `namespaces`. Only managed Tinybird's token carries row
			 * filters, so an org's own ClickHouse, a vanilla ClickHouse, a deployment without the
			 * signing key and a read declared to span organizations are all refused.
			 */
			const limitedRoute = Effect.fnUntraced(function* (
				tenant: ExecutionTenant,
				purpose: RoutePurpose,
				label: string,
				scope: RouteScope | undefined,
				namespaces: ReadonlyArray<string>,
			) {
				yield* Effect.annotateCurrentSpan({
					"maple.data_scope.limited": true,
					"maple.data_scope.namespaces": namespaces.length,
				})
				if (scope?.kind === "cross-org") {
					return yield* outsideScope(
						label,
						"Your role is limited to some namespaces and cannot read across organizations.",
					)
				}
				if (!orgScopedReadsApply(env)) {
					return yield* outsideScope(
						label,
						"Your role is limited to some namespaces, which this deployment's warehouse cannot enforce.",
					)
				}
				// An org's own ClickHouse overrides reads and caller SQL, and has no token to carry a row filter.
				if (purpose !== "ingest") {
					const override = yield* orgClickHouseSettings.resolveRuntimeConfig(tenant.orgId).pipe(
						Effect.catchTag("@maple/http/errors/OrgClickHouseSettingsPersistenceError", (error) =>
							Effect.fail(
								new WarehouseUpstreamError({
									message: `Could not load the org's data connection settings: ${error.message}`,
									pipeName: label,
									cause: error,
								}),
							),
						),
					)
					if (Option.isSome(override)) {
						return yield* outsideScope(
							label,
							"Your role is limited to some namespaces, which this organization's own ClickHouse cannot enforce.",
						)
					}
				}
				const statement = scope?.kind === "tenant" ? scope.sql : undefined
				const rowFilters = yield* limitedRowFilters(namespaces, label, statement)
				const jwt = yield* orgTokens
					.getOrgReadToken(
						tenant.orgId,
						statement === undefined ? "raw-sql" : "trusted-read",
						statement,
						rowFilters,
					)
					.pipe(
						Effect.mapError(
							(error) =>
								new WarehouseConfigError({
									pipeName: label,
									message: `Org-scoped read token is unavailable: ${error.message}`,
								}),
						),
					)
				yield* Effect.annotateCurrentSpan("clientSource", "managed")
				yield* Effect.annotateCurrentSpan("maple.tinybird.token.scope", "org_jwt_limited")
				// A partition of its own, so a limited read never shares a client with an unlimited one.
				const clientCacheKey = `limited:${purpose}:${tenant.orgId}:${Policy.dataScopeKey({ _tag: "Namespaces", namespaces })}`
				if (purpose === "ingest") {
					yield* Effect.annotateCurrentSpan("db.client", "tinybird-sdk")
					return {
						source: "org-jwt" as const,
						config: { kind: "tinybird" as const, host: env.TINYBIRD_HOST, token: jwt },
						clientCacheKey,
					}
				}
				const managed = yield* resolveManagedConfig()
				if (managed.config.kind === "tinybird") {
					return {
						source: "org-jwt" as const,
						config: { ...managed.config, token: jwt },
						clientCacheKey,
					}
				}
				if (managed.config.kind === "tinybird-gateway") {
					return {
						source: "org-jwt" as const,
						config: { ...managed.config, password: jwt },
						clientCacheKey,
					}
				}
				return yield* outsideScope(
					label,
					"Your role is limited to some namespaces, which this deployment's warehouse cannot enforce.",
				)
			})

			/** The org-scoped token a compiled read of `tenant` runs on where org-scoped reads are on. */
			const orgReadToken = (tenant: ExecutionTenant, label: string, sql: string) =>
				orgTokens.getOrgReadToken(tenant.orgId, "trusted-read", sql).pipe(
					// A compiled read has no token error of its own: a token that cannot be minted
					// is this deployment's configuration, and it fails the read closed.
					Effect.mapError(
						(error) =>
							new WarehouseConfigError({
								pipeName: label,
								message: `Org-scoped read token is unavailable: ${error.message}`,
							}),
					),
				)

			/**
			 * The single routing decision: purpose → backend + credentials.
			 *
			 *   ingest → a tenant's read on managed Tinybird?
			 *              managed Tinybird, org-scoped JWT             (source: org-jwt)
			 *            else managed Tinybird Events API               (source: managed)
			 *   read   → org BYO row? that org's ClickHouse             (source: org-byo)
			 *            a tenant's read on managed tinybird/gateway?
			 *              org-scoped JWT                               (source: org-jwt)
			 *            else env: tinybird-gateway|clickhouse|tinybird (source: managed)
			 *   raw    → org BYO row? that org's ClickHouse             (source: org-byo)
			 *            managed tinybird/gateway? org-scoped JWT       (source: org-jwt)
			 *            managed vanilla CH? self-hosted mode only      (source: managed)
			 *
			 * Ingest notes (why writes NEVER follow the read routing):
			 * - BILLING: this path bypasses the ingest gateway, where Autumn usage
			 *   metering happens. Today's only `ingest` callers — demo seed, service-map
			 *   rollups, alert checks — are derived/internal/demo data and deliberately
			 *   unmetered. Net-new *customer* telemetry must go through the ingest
			 *   gateway (as the Cloudflare edge-metrics poller does) so it is metered.
			 * - When CLICKHOUSE_URL is set, the managed READ backend is a read-only
			 *   query gateway that rejects inserts ("Only SELECT or DESCRIBE queries
			 *   are supported. Got: InsertQuery"), and a per-org BYO override is a read
			 *   concern. Tinybird is the only writable warehouse (TINYBIRD_HOST/TOKEN
			 *   are required env). Routing writes anywhere else broke demo-seed
			 *   onboarding.
			 *
			 * Raw-SQL isolation invariants (defense-in-depth, preserved verbatim):
			 * BYO creds are already tenant-isolated; shared Tinybird gets a
			 * datasource-scoped org JWT (works through both the SDK and the CH
			 * gateway); a shared vanilla ClickHouse credential has no DB-enforced OrgId
			 * scope, so raw SQL there is allowed only in single-org self-hosted mode.
			 *
			 * Maple's own compiled tenant reads run behind the same JWT, on the read route and on
			 * tenant reads of the ingest route alike: a query compiled for another org than its
			 * tenant then returns nothing instead of that org's rows. Multi-org deployments must
			 * configure the signing key (checked at boot). The executor says which reads are one
			 * tenant's (`scope`); writes and cross-org reads never are and keep the shared token.
			 *
			 * The org's retention read horizon rides on that JWT too, so it holds for compiled reads
			 * and raw SQL alike. BYO ClickHouse orgs and env-level vanilla ClickHouse do not use the
			 * token and are not bounded: those orgs own their cluster.
			 */
			const resolveRouteEffect = Effect.fn("WarehouseQueryService.resolveRoute")(function* (
				tenant: ExecutionTenant,
				purpose: RoutePurpose,
				label: string,
				scope?: RouteScope,
			) {
				yield* Effect.annotateCurrentSpan("orgId", tenant.orgId)
				yield* Effect.annotateCurrentSpan("warehouse.route", purpose)
				// A caller limited to namespaces takes none of the routes below: its filtered token, or
				// nothing. Writes and capability probes read no rows.
				// The request's scope narrowed by the tenant's own; the result caches key on the same helper.
				const dataScope = yield* effectiveDataScope(tenant)
				if (dataScope._tag === "Namespaces" && (scope !== undefined || purpose === "raw")) {
					return yield* limitedRoute(tenant, purpose, label, scope, dataScope.namespaces)
				}
				// A read the executor verified is one tenant's always runs on the org-scoped token where
				// managed reads are Tinybird, so Tinybird keeps it to its org even if Maple compiled it for
				// another. Writes and cross-org reads carry no scope and keep the shared token; vanilla
				// ClickHouse has no such token.
				const orgScopedRead = scope?.kind === "tenant" && orgScopedReadsApply(env) ? scope : undefined

				if (purpose === "ingest" && orgScopedRead !== undefined) {
					const jwt = yield* orgReadToken(tenant, label, orgScopedRead.sql)
					yield* Effect.annotateCurrentSpan("clientSource", "managed")
					yield* Effect.annotateCurrentSpan("query.routing", "ingest")
					yield* Effect.annotateCurrentSpan("db.client", "tinybird-sdk")
					yield* Effect.annotateCurrentSpan("maple.tinybird.token.scope", "org_jwt")
					return {
						source: "org-jwt" as const,
						config: { kind: "tinybird" as const, host: env.TINYBIRD_HOST, token: jwt },
						clientCacheKey: `ingest-read:${tenant.orgId}`,
					}
				}

				if (purpose === "ingest") {
					// Legacy attrs, dual-emitted until dashboards move to `warehouse.*`.
					yield* Effect.annotateCurrentSpan("clientSource", "managed")
					yield* Effect.annotateCurrentSpan("query.routing", "ingest")
					yield* Effect.annotateCurrentSpan("db.client", "tinybird-sdk")
					return {
						source: "managed" as const,
						config: {
							kind: "tinybird" as const,
							host: env.TINYBIRD_HOST,
							token: Redacted.value(env.TINYBIRD_TOKEN),
						},
						clientCacheKey: "write:managed",
					}
				}

				// A per-org BYO ClickHouse row (`org_clickhouse_settings`) overrides the
				// managed upstream for that org's reads AND raw SQL (the credentials are
				// already tenant-isolated).
				// A failed settings read is transient and not actionable on a data page,
				// so queries report it as the retryable warehouse outage.
				const override = yield* orgClickHouseSettings.resolveRuntimeConfig(tenant.orgId).pipe(
					Effect.catchTag("@maple/http/errors/OrgClickHouseSettingsPersistenceError", (error) =>
						Effect.fail(
							new WarehouseUpstreamError({
								message: `Could not load the org's data connection settings: ${error.message}`,
								pipeName: label,
								cause: error,
							}),
						),
					),
				)
				if (Option.isSome(override)) {
					yield* Effect.annotateCurrentSpan("clientSource", "org_override")
					yield* Effect.annotateCurrentSpan("db.client", "clickhouse")
					const accessHeaders = resolveClickHouseAccessHeaders(
						override.value,
						env,
						override.value.url,
					)
					return {
						source: "org-byo" as const,
						config: {
							kind: "clickhouse" as const,
							url: override.value.url,
							username: override.value.user,
							password: override.value.password,
							database: override.value.database,
							...(accessHeaders !== undefined ? { headers: accessHeaders } : undefined),
						},
						clientCacheKey: purpose === "raw" ? `raw:${tenant.orgId}` : `read:${tenant.orgId}`,
					}
				}

				yield* Effect.annotateCurrentSpan("clientSource", "managed")
				const managed = yield* resolveManagedConfig()
				if (purpose === "read" && orgScopedRead === undefined) {
					// The org token carries the org's retention read horizon. `warmRoute` lands here,
					// so the reads a request then fans out find it cached instead of each asking Postgres.
					if (orgScopedReadsApply(env)) yield* retention.readHorizon(tenant.orgId)
					return { source: "managed" as const, ...managed }
				}

				// Raw SQL on the shared warehouse needs tenant isolation. Shared Tinybird
				// is isolated with a datasource-scoped JWT; the same token works through
				// both the SDK and Tinybird's ClickHouse-compatible gateway.
				const clientCacheKey = `${purpose === "read" ? "read" : "raw"}:${tenant.orgId}`
				if (managed.config.kind === "tinybird" || managed.config.kind === "tinybird-gateway") {
					const jwt =
						purpose === "read" && orgScopedRead !== undefined
							? yield* orgReadToken(tenant, label, orgScopedRead.sql)
							: yield* orgTokens.getOrgReadToken(tenant.orgId, "raw-sql")
					yield* Effect.annotateCurrentSpan("maple.tinybird.token.scope", "org_jwt")
					return {
						source: "org-jwt" as const,
						config:
							managed.config.kind === "tinybird"
								? { ...managed.config, token: jwt }
								: { ...managed.config, password: jwt },
						clientCacheKey,
					}
				}

				// A shared vanilla ClickHouse credential has no database-enforced OrgId
				// scope. It is safe only in Maple's single-org self-hosted deployment mode.
				if (Str.toLowerCase(env.MAPLE_AUTH_MODE) !== "self_hosted") {
					return yield* new WarehouseConfigError({
						pipeName: label,
						message:
							"Raw SQL on managed vanilla ClickHouse is available only in single-org self-hosted mode",
					})
				}
				return { source: "managed" as const, config: managed.config, clientCacheKey }
			})

			function resolveRoute(
				tenant: ExecutionTenant,
				purpose: "read",
				label: string,
			): Effect.Effect<WarehouseRoute, WarehouseTrustedRouteError>
			function resolveRoute(
				tenant: ExecutionTenant,
				purpose: "ingest",
				label: string,
			): Effect.Effect<WarehouseRoute>
			function resolveRoute(
				tenant: ExecutionTenant,
				purpose: "read" | "ingest",
				label: string,
			): Effect.Effect<WarehouseRoute, WarehouseTrustedRouteError>
			function resolveRoute(
				tenant: ExecutionTenant,
				purpose: "raw",
				label: string,
			): Effect.Effect<WarehouseRoute, WarehouseRawRouteError>
			function resolveRoute(
				tenant: ExecutionTenant,
				purpose: RoutePurpose,
				label: string,
				scope?: RouteScope,
			): Effect.Effect<WarehouseRoute, WarehouseRawRouteError>
			function resolveRoute(
				tenant: ExecutionTenant,
				purpose: RoutePurpose,
				label: string,
				scope?: RouteScope,
			): Effect.Effect<WarehouseRoute, WarehouseRawRouteError> {
				return resolveRouteEffect(tenant, purpose, label, scope)
			}

			// Credential-rotation self-heal. `resolveRuntimeConfig` answers from a
			// stale-tolerant memo, so a rotated BYO ClickHouse password keeps resolving
			// to the retired credential until the entry ages out; the executor calls
			// this on `WarehouseAuthError` and retries once. The boolean it returns is
			// the retry gate — `false` for managed orgs, where re-resolving would
			// produce the same shared credential that just failed.
			const invalidateRoute: NonNullable<WarehouseExecutorDeps["invalidateRoute"]> = (tenant) =>
				orgClickHouseSettings.invalidateRuntimeConfig(tenant.orgId)

			return makeWarehouseExecutor({
				createClient: (config) =>
					sqlClientFactory(config).pipe(Effect.provideService(HttpClient.HttpClient, http)),
				resolveRoute,
				invalidateRoute,
			})
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(FetchHttpClient.layer),
		Layer.provide(
			Layer.mergeAll(
				OrgClickHouseSettingsService.layer,
				TinybirdOrgTokenService.layerWithoutDependencies,
			),
		),
		// One instance under both: the route warms the horizon cache the token reads.
		Layer.provide(RetentionService.layer),
	)
}

/**
 * Provides the package-level `WarehouseExecutor` for a tenant from the
 * request's existing `WarehouseQueryService`. The executor is a pure facade,
 * so installing the service directly avoids constructing a request-local
 * Layer (and the extra scope that comes with it).
 */
export const provideWarehouseExecutorFromTenant = (tenant: TenantContext) =>
	Effect.provideServiceEffect(
		WarehouseExecutor,
		Effect.map(WarehouseQueryService, (warehouse) => warehouse.asExecutor(tenant)),
	)

export const __testables = {
	createClickHouseSqlClient,
	createTinybirdSqlClient,
	clickHouseSessionSettings,
}

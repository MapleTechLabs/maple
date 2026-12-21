import * as ClickHouseHttp from "@maple-dev/effect-clickhouse-http"
import { Effect, Order, Redacted, Ref, Array as Arr, Record as Rec, String as Str, Option } from "effect"
import { Base64 } from "effect/encoding"
import type { HttpClient } from "effect/http"
import {
	BackendDialect,
	WarehouseDriverError,
	type ClickHouseProtocolBackendConfig,
	type WarehouseResponseLimitError,
	type WarehouseSqlClient,
} from "@maple/query-engine/execution"
import { responseLimitError } from "./response-limit-error"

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
					...Option.match(Option.fromUndefinedOr(error.type), {
						onNone: () => undefined,
						onSome: (type) => ({ type }),
					}),
					cause: redactedMessage === error.message ? error : redactedMessage,
				})
			}
			const message = redact(error.message)
			return new WarehouseDriverError({
				reason: "server",
				status: error.status,
				message,
				...Option.match(Option.fromUndefinedOr(error.code), {
					onNone: () => undefined,
					onSome: (code) => ({ code }),
				}),
				...Option.match(Option.fromUndefinedOr(error.type), {
					onNone: () => undefined,
					onSome: (type) => ({ type }),
				}),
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

export const clickHouseSessionSettings = (kind: ClickHouseProtocolBackendConfig["kind"]) => {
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

export const createClickHouseSqlClient = (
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
						...Option.match(Option.fromUndefinedOr(settings), {
							onNone: () => undefined,
							onSome: (settings) => ({ settings }),
						}),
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

/**
 * ClickHouse HTTP client mirroring `execClickHouse` in
 * `apps/api/src/workflows/ClickHouseSchemaApplyWorkflow.run.ts`.
 */
import { Effect, Option, Predicate, Schema, String as Str } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"

export interface ClickHouseConfig {
	readonly url: string
	readonly user: string
	readonly password: string
	readonly database: string
}

/** ClickHouse answered with a non-2xx status. */
export class ClickHouseError extends Schema.TaggedError<ClickHouseError>()(
	"@maple/clickhouse-cli/ClickHouseError",
	{ status: Schema.Number, body: Schema.String, message: Schema.String },
) {}

/** The request never got a response (DNS, refused connection, TLS). */
export class ClickHouseRequestError extends Schema.TaggedError<ClickHouseRequestError>()(
	"@maple/clickhouse-cli/ClickHouseRequestError",
	{ message: Schema.String, cause: Schema.Defect() },
) {}

export type ClickHouseFailure = ClickHouseError | ClickHouseRequestError

/** Trims ClickHouse's stack-trace verbosity to one line for the headline. */
const clickHouseError = (status: number, body: string): ClickHouseError =>
	new ClickHouseError({
		status,
		body,
		message: `ClickHouse ${status}: ${Str.slice(0, 500)(Str.split("\n")(body)[0] ?? "")}`,
	})

/**
 * `database` goes in both the header and `?database=`: CH Cloud's 24.x analyzer sometimes fails
 * to resolve unqualified table names in MV bodies with only the header (`Code: 60. UNKNOWN_TABLE`).
 */
export const exec = (
	config: ClickHouseConfig,
	sql: string,
): Effect.Effect<string, ClickHouseFailure, HttpClient.HttpClient> =>
	Effect.gen(function* () {
		const client = yield* HttpClient.HttpClient
		const url = `${Str.replace(/\/$/, "")(config.url)}/?database=${encodeURIComponent(config.database)}`
		const base = HttpClientRequest.post(url, {
			headers: {
				"Content-Type": "text/plain",
				"X-ClickHouse-User": config.user,
				"X-ClickHouse-Database": config.database,
			},
		}).pipe(HttpClientRequest.bodyText(sql))
		const request =
			config.password.length > 0
				? HttpClientRequest.setHeader(base, "X-ClickHouse-Key", config.password)
				: base
		// Never follow redirects with database credentials attached.
		const fetchOptions = yield* Effect.serviceOption(FetchHttpClient.RequestInit)
		const response = yield* client.execute(request).pipe(
			Effect.provideService(FetchHttpClient.RequestInit, {
				...Option.getOrElse(fetchOptions, () => ({})),
				redirect: "manual",
			}),
		)
		if ((response.status >= 300 && response.status < 400) || response.status === 0) {
			return yield* new ClickHouseError({
				status: response.status,
				body: "",
				message: `ClickHouse redirect responses are not allowed (${response.status})`,
			})
		}
		const body = yield* response.text
		if (response.status < 200 || response.status >= 300) {
			return yield* clickHouseError(response.status, body)
		}
		return body
	}).pipe(
		Effect.catchTag("HttpClientError", (error) =>
			Effect.fail(
				new ClickHouseRequestError({
					// The transport's own message (what `fetch` rejected with) reads better than the wrapper's.
					message: Predicate.isError(error.cause) ? error.cause.message : error.message,
					cause: error,
				}),
			),
		),
	)

export const ping = (
	config: ClickHouseConfig,
): Effect.Effect<string, ClickHouseFailure, HttpClient.HttpClient> =>
	exec(config, "SELECT version() FORMAT TabSeparated").pipe(Effect.map(Str.trim))

import {
	Number as Num,
	Effect,
	Option,
	Redacted,
	Result,
	Schema,
	Stream,
	Array as Arr,
	String as Str,
} from "effect"
import { HttpClient, HttpClientRequest, type HttpClientError } from "effect/http"
import {
	WarehouseDriverError,
	type TinybirdBackendConfig,
	type WarehouseResponseLimits,
	type WarehouseSqlClient,
} from "@maple/query-engine/execution"
import { responseLimitError } from "./response-limit-error"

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
	for (let i = 0; i < value.length; i = Num.increment(i)) {
		if (!isPlainRow(value[i])) return false
	}
	return true
}
const TinybirdErrorBody = Schema.Struct({ error: Schema.String })
const decodeTinybirdErrorBody = Schema.decodeUnknownOption(Schema.fromJsonString(TinybirdErrorBody))
const encodeEventRow = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const TINYBIRD_ERROR_BODY_BYTES = Num.multiply(16, 1024)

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
					const total = Num.sum(acc.total, chunk.byteLength)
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
				remaining = Num.subtract(remaining, part.length)
				return part
			}),
			Stream.takeUntil(() => remaining === 0),
			Stream.runCollect,
			Effect.map((parts) => {
				const bytes = new Uint8Array(Num.subtract(maxBytes, remaining))
				let offset = 0
				for (const part of parts) {
					bytes.set(part, offset)
					offset = Num.sum(offset, part.length)
				}
				return new TextDecoder().decode(bytes)
			}),
		)
	})

export const createTinybirdSqlClient = (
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

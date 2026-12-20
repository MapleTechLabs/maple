import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { createClickHouseSqlClient } from "./clickhouse-client"
import { createTinybirdSqlClient } from "./tinybird-client"

/** An HttpClient whose transport is the given fetch stand-in. */
export const httpWith = (request: typeof fetch) =>
	FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, request)))

// Driver construction reads its HttpClient from context and touches no network,
// so building a test client synchronously is exact.
export const makeClickHouseTestClient = (
	config: Parameters<typeof createClickHouseSqlClient>[0],
	requestFetch: typeof fetch = fetch,
) => Effect.runSync(createClickHouseSqlClient(config).pipe(Effect.provide(httpWith(requestFetch))))

export const makeTinybirdTestClient = (
	config: Parameters<typeof createTinybirdSqlClient>[0],
	requestFetch: typeof fetch = fetch,
) => Effect.runSync(createTinybirdSqlClient(config).pipe(Effect.provide(httpWith(requestFetch))))

/** The Effect HttpClient hands fetch a `Uint8Array` body; decode it for assertions. */
export const requestBodyText = (body: RequestInit["body"]): string =>
	body instanceof Uint8Array ? new TextDecoder().decode(body) : typeof body === "string" ? body : ""

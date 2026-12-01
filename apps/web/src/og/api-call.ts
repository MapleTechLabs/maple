import { Duration, Effect, Schema, type Scope } from "effect"
import {
	FetchHttpClient,
	HttpClient,
	HttpClientRequest,
	type HttpClientError,
	type HttpClientResponse,
} from "effect/http"
import type { ApiTarget } from "../worker-env"

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** The API target's own fetch: the service binding when bound, so the call never leaves Cloudflare. */
const targetFetch =
	(api: ApiTarget): typeof globalThis.fetch =>
	(input, init) =>
		api.fetch(new Request(input, init))

/**
 * Runs `use` over the app's fetch-backed client, sending through `fetch`, untraced, under a timeout that covers reading the body.
 *
 * Untraced because these calls never had spans: an OG image request is no trace of its own, and
 * the share page's server span is the one place they are timed.
 */
export const withFetchClient = <A, E>(
	fetch: typeof globalThis.fetch,
	timeout: Duration.Input,
	use: (
		client: HttpClient.HttpClient.With<HttpClientError.HttpClientError, Scope.Scope>,
	) => Effect.Effect<A, E, Scope.Scope>,
) =>
	Effect.gen(function* () {
		const client = yield* HttpClient.HttpClient
		return yield* use(HttpClient.withScope(client))
	}).pipe(
		Effect.scoped,
		Effect.timeout(timeout),
		Effect.provideService(FetchHttpClient.Fetch, fetch),
		Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
	)

/** POSTs `body` as JSON to `path` on the API, then reads the response with `read`. */
export const postToApi = <A, E>(
	api: ApiTarget,
	path: string,
	body: unknown,
	timeout: Duration.Input,
	read: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, E>,
) =>
	withFetchClient(targetFetch(api), timeout, (client) =>
		client
			.execute(
				HttpClientRequest.post(new URL(path, api.baseUrl)).pipe(
					HttpClientRequest.bodyText(encodeJson(body), "application/json"),
				),
			)
			.pipe(Effect.flatMap(read)),
	)

/**
 * The Access team's signing keys (`/cdn-cgi/access/certs`), cached in the isolate. A token whose
 * `kid` is not cached triggers one refetch, at most every {@link MIN_REFETCH_MS}, so random kids
 * cannot turn every request into a certs fetch. Concurrent misses share one fetch, and a failed
 * refetch keeps serving the last keys for {@link JWKS_GRACE_MS}.
 */
import { Array as Arr, Clock, Duration, Effect, Number as Num, Option, Ref, Schema, Semaphore } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"

/** How long fetched keys are trusted without a refetch. */
export const JWKS_TTL_MS = 600_000
/** The shortest gap between two certs fetches, whether the last one worked or not. */
export const MIN_REFETCH_MS = 30_000
/** Past the TTL, keys still serve this long while refetches fail, so a certs blip is not an outage. */
export const JWKS_GRACE_MS = 3_600_000
/** The certs fetch holds a request; it must not hang it. */
export const JWKS_FETCH_TIMEOUT: Duration.Input = "5 seconds"

export const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const

const Jwk = Schema.Struct({
	kid: Schema.String,
	kty: Schema.String,
	n: Schema.optional(Schema.String),
	e: Schema.optional(Schema.String),
})

const Jwks = Schema.Struct({ keys: Schema.Array(Jwk) })

interface CachedKeys {
	readonly keys: ReadonlyMap<string, CryptoKey>
	readonly fetchedAt: number
}

interface CacheState {
	readonly cached: Option.Option<CachedKeys>
	/** The last fetch attempt, successful or not: the refetch rate limit. */
	readonly attemptedAt: Option.Option<number>
}

/** One per isolate: create it in the Worker init, share it across requests. */
export interface JwksCache {
	readonly state: Ref.Ref<CacheState>
	readonly lock: Semaphore.Semaphore
}

export const makeJwksCache: Effect.Effect<JwksCache> = Effect.all({
	state: Ref.make<CacheState>({ cached: Option.none(), attemptedAt: Option.none() }),
	lock: Semaphore.make(1),
})

/** The certs endpoint was unreachable, refused, or answered something that is not a key set. */
export class JwksUnavailable extends Schema.TaggedError<JwksUnavailable>()(
	"@maple/internal/JwksUnavailable",
	{ message: Schema.String },
) {}

export const certsUrl = (teamDomain: string) => `https://${teamDomain}/cdn-cgi/access/certs`

/** `None` for a key WebCrypto refuses: one bad key must not take the whole set down. */
const importRsaKey = (n: string, e: string) =>
	Effect.tryPromise({
		try: () =>
			crypto.subtle.importKey("jwk", { kty: "RSA", n, e, alg: "RS256", ext: true }, RS256, false, [
				"verify",
			]),
		catch: () => new JwksUnavailable({ message: "a certs key did not import" }),
	}).pipe(Effect.option)

const fetchKeys = Effect.fn("internal.access.fetch_jwks")(
	function* (teamDomain: string) {
		const base = yield* HttpClient.HttpClient
		const response = yield* HttpClient.filterStatusOk(base).execute(
			HttpClientRequest.get(certsUrl(teamDomain)),
		)
		const body = yield* HttpClientResponse.schemaBodyJson(Jwks)(response)
		const rsa = Arr.filter(body.keys, (key) => key.kty === "RSA")
		const entries = yield* Effect.forEach(rsa, (key) =>
			key.n === undefined || key.e === undefined
				? Effect.succeedNone
				: importRsaKey(key.n, key.e).pipe(
						Effect.map(Option.map((imported) => [key.kid, imported] as const)),
					),
		)
		return new Map(Arr.getSomes(entries))
	},
	Effect.timeoutOrElse({
		duration: JWKS_FETCH_TIMEOUT,
		orElse: () => Effect.fail(new JwksUnavailable({ message: "the certs request timed out" })),
	}),
	Effect.catchTags({
		HttpClientError: () => Effect.fail(new JwksUnavailable({ message: "the certs request failed" })),
		SchemaError: () =>
			Effect.fail(new JwksUnavailable({ message: "the certs response is not a key set" })),
	}),
)

const lookup = (cached: Option.Option<CachedKeys>, kid: string): Option.Option<CryptoKey> =>
	Option.flatMap(cached, (entry) => Option.fromUndefinedOr(entry.keys.get(kid)))

const isWithin = (since: Option.Option<number>, now: number, ms: number): boolean =>
	Option.exists(since, (at) => Num.subtract(now, at) < ms)

const freshness = (state: CacheState, now: number) => {
	const fetchedAt = Option.map(state.cached, (entry) => entry.fetchedAt)
	return {
		fresh: isWithin(fetchedAt, now, JWKS_TTL_MS),
		usable: isWithin(fetchedAt, now, Num.sum(JWKS_TTL_MS, JWKS_GRACE_MS)),
	}
}

/** Under the lock: the cache again (another fiber may have just fetched), then at most one fetch. */
const refresh = (cache: JwksCache, teamDomain: string, kid: string) =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis
		const state = yield* Ref.get(cache.state)
		const { fresh, usable } = freshness(state, now)
		const hit = lookup(state.cached, kid)
		if (fresh && Option.isSome(hit)) return hit
		const graceKey = usable ? hit : Option.none<CryptoKey>()
		// Fetched too recently: a rotated kid waits, and a down endpoint is not hammered.
		if (isWithin(state.attemptedAt, now, MIN_REFETCH_MS)) {
			if (Option.isNone(state.cached) && Option.isNone(graceKey))
				return yield* new JwksUnavailable({ message: "the certs request failed recently" })
			return graceKey
		}
		yield* Ref.update(cache.state, (s) => ({ ...s, attemptedAt: Option.some(now) }))
		const fetched = yield* Effect.result(fetchKeys(teamDomain))
		if (fetched._tag === "Success") {
			yield* Ref.update(cache.state, (s) => ({
				...s,
				cached: Option.some({ keys: fetched.success, fetchedAt: now }),
			}))
			return Option.fromUndefinedOr(fetched.success.get(kid))
		}
		if (Option.isNone(graceKey)) return yield* fetched.failure
		yield* Effect.logWarning("Access certs refetch failed; serving cached keys").pipe(
			Effect.annotateLogs({ "error.message": fetched.failure.message }),
		)
		return graceKey
	})

/**
 * The key for `kid`, from the cache when it is fresh. `None` means the team does not sign with
 * that key (or a refetch for it ran too recently).
 */
export const keyFor = (cache: JwksCache, teamDomain: string, kid: string) =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis
		const state = yield* Ref.get(cache.state)
		const hit = lookup(state.cached, kid)
		if (freshness(state, now).fresh && Option.isSome(hit)) return hit
		return yield* cache.lock.withPermit(refresh(cache, teamDomain, kid))
	})

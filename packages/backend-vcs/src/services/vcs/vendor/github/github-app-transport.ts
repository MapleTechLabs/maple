import {
	Number as N,
	Clock,
	DateTime,
	Duration,
	Effect,
	Option,
	Redacted,
	Schedule,
	Schema,
	String as Str,
} from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import type { Option as Opt } from "effect"
import { timestampMs } from "@maple/backend-platform/time"
import { pemToPkcs8, RS256, signJwt } from "@maple/backend-platform/jwt"
import * as VendorHttp from "@maple/backend-platform/vendor-http"
import { type ExpiringStore } from "@maple/backend-platform/expiring-store"
import { type InstallationToken } from "../../installation-tokens"
import { GithubAppError } from "./github-app-errors"

const GITHUB_API_VERSION = "2022-11-28"
export const USER_AGENT = "maple-vcs-integration"

// Ride out short rate limits inline; anything longer is surfaced so the caller
// can defer (backfill requeues from a cursor; other jobs get a delayed retry).
const INLINE_BACKOFF_CAP_S = 30
// Retire a cached token this early so it never expires mid-request. Tokens last
// ~1h, so the extra minute just costs an occasional re-mint.
const INSTALLATION_TOKEN_EXPIRY_SKEW_MS = 60_000
// A cached token that lacks `actions: read` is re-minted once it is this old, so a permission
// accepted since the mint applies within minutes, not when the token expires.
const PERMISSION_DENIAL_RECHECK_MS = Duration.toMillis(Duration.minutes(5))
// A token without the billing permission is re-minted once it is this old: a person who accepts the
// permission in GitHub and tries again is not kept waiting, and two reads in a row mint once.
const BILLING_PERMISSION_RECHECK_MS = 10_000

// A GitHub rate-limit response is a 429, or a 403 that carries `retry-after` /
// reports zero remaining (the secondary-limit shape). Plain 403s (permissions)
// are NOT rate limits.
const classifyGithub = (refusal: VendorHttp.VendorRefusal): VendorHttp.VendorFailureKind | undefined =>
	refusal.status === 403 &&
	(refusal.headers["retry-after"] !== undefined || refusal.headers["x-ratelimit-remaining"] === "0")
		? "rate_limited"
		: undefined

/** GitHub's error body is `{ message, documentation_url }`. */
const GithubErrorBody = Schema.Struct({ message: Schema.String })
const decodeGithubErrorBody = Schema.decodeUnknownOption(Schema.fromJsonString(GithubErrorBody))
const githubDetail = (body: string) =>
	Option.match(decodeGithubErrorBody(body), { onNone: () => undefined, onSome: (b) => b.message })

const decodeJsonText = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))

/**
 * What GitHub answered: a 2xx body, or a refusal the caller reads by status. Rate limits,
 * timeouts and transport failures never become an answer; they fail as a `GithubAppError`.
 */
export type GithubAnswer =
	| { readonly ok: true; readonly body: string }
	| {
			readonly ok: false
			readonly status: number
			readonly body: string
			readonly detail?: string
			readonly location?: string
	  }

/** The refusal status of an answer; none for a 2xx. */
export const statusOf = (answer: GithubAnswer) => (answer.ok ? undefined : answer.status)

export const isOk = (answer: GithubAnswer): boolean => answer.ok

export const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 307, 308])

/** An installation or user token, in the `token` scheme GitHub documents for both. */
export const tokenAuth =
	(token: string): VendorHttp.VendorAuth =>
	(request) =>
		HttpClientRequest.setHeader(request, "authorization", `token ${token}`)

/** Per attempt: the answer's headers and, for a read into memory, its whole body. */
export const REQUEST_TIMEOUT = Duration.seconds(30)

const GithubInstallationTokenResponse = Schema.Struct({
	token: Schema.String,
	expires_at: Schema.String,
	// What the installation has accepted, e.g. `{ actions: "read" }`. A permission it never
	// accepted is absent, so its calls would 403.
	permissions: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
})
export const decodeInstallationToken = Schema.decodeUnknownEffect(GithubInstallationTokenResponse)

/** GitHub answers 401 to a revoked or expired token; some endpoints answer 403 "Bad credentials". */
const rejectsCredentials = (answer: GithubAnswer) =>
	!answer.ok &&
	(answer.status === 401 ||
		(answer.status === 403 &&
			(answer.detail === "Bad credentials" || Str.includes("Bad credentials")(answer.body))))

interface GithubCall {
	readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
	readonly url: string
	readonly auth: VendorHttp.VendorAuth
	readonly accept?: string
	/** Sent as JSON. */
	readonly body?: unknown
	readonly errorMessage: string
	/** Retry transient failures; defaults to the kit's rule (GET and DELETE only). */
	readonly retry?: boolean
}

export interface ResolvedAppConfig {
	readonly appId: string
	readonly privateKeyPem: string
	readonly apiBaseUrl: string
}

export const failure = (answer: GithubAnswer, context: string, scope?: "installation" | "repository") =>
	Effect.fail(
		new GithubAppError({
			message: `${context} failed: ${statusOf(answer) ?? ""} ${Str.slice(0, 300)(answer.body)}`,
			...(answer.ok ? undefined : { status: answer.status }),
			// The key is left out, not undefined: the error's constructor refuses `scope: undefined`.
			...Option.match(Option.fromUndefinedOr(scope), {
				onNone: () => undefined,
				onSome: (scope) => ({ scope }),
			}),
		}),
	)

export const parseJson = (answer: GithubAnswer, context: string) =>
	decodeJsonText(answer.body).pipe(
		Effect.mapError(
			(cause) => new GithubAppError({ message: `${context} returned a non-JSON response`, cause }),
		),
	)
export const repoBase = (config: ResolvedAppConfig, owner: string, repo: string) =>
	`${config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`

export const makeGithubTransport = (
	env: { readonly GITHUB_APP_ID: Opt.Option<string>; readonly GITHUB_API_BASE_URL: string },
	appPrivateKey: Option.Option<Redacted.Redacted>,
	httpClient: HttpClient.HttpClient,
	installationTokens: ExpiringStore<InstallationToken>,
) => {
	/** The kit over GitHub; every call names its whole URL, so the base is empty. */
	const githubHttp = (
		auth: VendorHttp.VendorAuth,
		headers: Readonly<Record<string, string>>,
		retry?: Schedule.Schedule<unknown>,
	) =>
		VendorHttp.make({
			httpClient,
			peerService: "github",
			baseUrl: "",
			auth,
			headers,
			classify: classifyGithub,
			detail: githubDetail,
			toError: (error: VendorHttp.VendorHttpError) => error,
			timeout: REQUEST_TIMEOUT,
			// Short rate limits are ridden out inline; anything longer is surfaced to defer.
			maxRetryAfter: Duration.seconds(INLINE_BACKOFF_CAP_S),
			rateLimitResetHeader: "x-ratelimit-reset",
			rateLimitResetFormat: "epoch-seconds",
			...Option.match(Option.fromUndefinedOr(retry), {
				onNone: () => undefined,
				onSome: (retry) => ({ retry }),
			}),
		})

	const apiHeaders = (accept = "application/vnd.github+json") => ({
		accept,
		"x-github-api-version": GITHUB_API_VERSION,
		"user-agent": USER_AGENT,
	})

	/**
	 * A rate limit too far out to wait inline carries its wait; one already waited out once
	 * (or with no wait given) defers at least a minute, so a server reporting tiny waits
	 * cannot drive an immediate-redelivery loop.
	 */
	const rateLimitError = (error: VendorHttp.VendorHttpError) => {
		const waited = error.retryAfterSeconds
		const retryAfterSeconds =
			waited !== undefined && waited > INLINE_BACKOFF_CAP_S ? waited : N.max(waited ?? 60, 60)
		return new GithubAppError({
			message: `GitHub rate limited (retry after ${retryAfterSeconds}s)`,
			...Option.match(Option.fromUndefinedOr(error.status), {
				onNone: () => undefined,
				onSome: (status) => ({ status }),
			}),
			retryAfterSeconds,
		})
	}

	/** A refusal with a status is an answer; a rate limit, timeout or broken transport fails. */
	const answerOf = (
		error: VendorHttp.VendorHttpError,
		errorMessage: string,
	): Effect.Effect<GithubAnswer, GithubAppError> => {
		if (error.kind === "rate_limited") return Effect.fail(rateLimitError(error))
		if (error.status === undefined)
			return Effect.fail(new GithubAppError({ message: errorMessage, cause: error }))
		return Effect.succeed({
			ok: false,
			status: error.status,
			body: error.body ?? "",
			...Option.match(Option.fromUndefinedOr(error.detail), {
				onNone: () => undefined,
				onSome: (detail) => ({ detail }),
			}),
			...Option.match(Option.fromUndefinedOr(error.location), {
				onNone: () => undefined,
				onSome: (location) => ({ location }),
			}),
		})
	}

	// Every GitHub REST call goes through here, so each attempt is one Client span with
	// `peer.service: github` and the URL path only: `search/code?q=` carries the caller's
	// search text, which has no business in telemetry. Tokens travel in headers.
	const send = (call: GithubCall): Effect.Effect<GithubAnswer, GithubAppError> =>
		githubHttp(call.auth, apiHeaders(call.accept))
			.text({
				method: call.method ?? "GET",
				path: call.url,
				...Option.match(Option.fromUndefinedOr(call.body), {
					onNone: () => undefined,
					onSome: (body) => ({ body }),
				}),
				...Option.match(Option.fromUndefinedOr(call.retry), {
					onNone: () => undefined,
					onSome: (retry) => ({ retry }),
				}),
			})
			.pipe(
				Effect.map((body): GithubAnswer => ({ ok: true, body })),
				Effect.catch((error) => answerOf(error, call.errorMessage)),
			)

	/** A same-origin redirect (a renamed repository) is followed once; another host's is not. */
	const sameOriginRedirect = (answer: GithubAnswer, from: string) => {
		if (answer.ok || !REDIRECT_STATUSES.has(answer.status) || answer.location === undefined)
			return undefined
		const target = Option.liftThrowable((location: string) => new URL(location, from))(answer.location)
		const source = Option.liftThrowable((url: string) => new URL(url))(from)
		return Option.isSome(target) && Option.isSome(source) && target.value.origin === source.value.origin
			? target.value.href
			: undefined
	}

	/** Drops a token GitHub rejected from the cache, so the next call mints a fresh one. */
	const evictIfRejected = (token: string, answer: GithubAnswer) =>
		rejectsCredentials(answer)
			? installationTokens
					.removeWhere((cached) => cached.token === token)
					.pipe(Effect.andThen(Effect.annotateCurrentSpan({ "vcs.provider.token_evicted": true })))
			: Effect.void

	/** A call with an installation (or user) token; a token GitHub rejects is evicted from the cache. */
	const tokenCall = (token: string, call: Omit<GithubCall, "auth">, follow: boolean) => {
		const once = (url: string) =>
			send({ ...call, url, auth: tokenAuth(token) }).pipe(
				Effect.tap((answer) => evictIfRejected(token, answer)),
			)
		return once(call.url).pipe(
			Effect.flatMap((answer) => {
				const next = follow ? sameOriginRedirect(answer, call.url) : undefined
				return next === undefined ? Effect.succeed(answer) : once(next)
			}),
		)
	}

	const resolveConfig: Effect.Effect<ResolvedAppConfig, GithubAppError> = Effect.gen(function* () {
		const appId = Option.getOrUndefined(env.GITHUB_APP_ID)
		const privateKey = Option.getOrUndefined(appPrivateKey)
		if (!appId || !privateKey) {
			return yield* new GithubAppError({
				message: "GitHub App is not configured (set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY)",
			})
		}
		return {
			appId,
			privateKeyPem: Redacted.value(privateKey),
			apiBaseUrl: Str.replace(/\/+$/, "")(env.GITHUB_API_BASE_URL),
		}
	})

	const importSigningKey = (pem: string) =>
		Effect.tryPromise({
			try: () => crypto.subtle.importKey("pkcs8", pemToPkcs8(pem), RS256, false, ["sign"]),
			catch: (cause) =>
				new GithubAppError({ message: "Failed to import GitHub App private key", cause }),
		})

	const mintAppJwt = Effect.fn("GithubAppClient.mintAppJwt")(function* (config: ResolvedAppConfig) {
		const nowSec = yield* Effect.map(DateTime.now, DateTime.toEpochSeconds)
		const key = yield* importSigningKey(config.privateKeyPem)
		// iat back-dated 60s for clock skew; exp under 10min per GitHub's limit.
		return yield* signJwt(
			key,
			RS256,
			{ alg: "RS256", typ: "JWT" },
			{ iat: N.subtract(nowSec, 60), exp: N.sum(nowSec, 540), iss: config.appId },
		).pipe(
			Effect.mapError(
				(error) =>
					new GithubAppError({
						message:
							error.reason === "encode" ? "Failed to encode App JWT" : "JWT signing failed",
						cause: error.cause,
					}),
			),
		)
	})

	const mintToken = Effect.fn("GithubAppClient.mintInstallationToken")(function* (
		externalInstallationId: string,
	) {
		yield* Effect.annotateCurrentSpan({ "vcs.provider.token_cache": "miss" })

		const config = yield* resolveConfig
		const jwt = yield* mintAppJwt(config)
		const response = yield* send({
			method: "POST",
			url: `${config.apiBaseUrl}/app/installations/${externalInstallationId}/access_tokens`,
			auth: VendorHttp.bearer(jwt),
			errorMessage: "Installation token request failed",
		})
		// A non-rate-limit failure here is the installation auth gate: the
		// authoritative "installation gone / suspended" signal (rate limits already
		// failed in `send`).
		if (!isOk(response)) return yield* failure(response, "Installation token request", "installation")
		const json = yield* parseJson(response, "Installation token request")
		const decoded = yield* decodeInstallationToken(json).pipe(
			Effect.mapError(
				(cause) => new GithubAppError({ message: "Unexpected installation token payload", cause }),
			),
		)
		// Cache it. If we can't read the expiry, skip caching rather than risk
		// reusing a token forever.
		const minted: InstallationToken = {
			token: decoded.token,
			expiresAtMs: timestampMs(decoded.expires_at),
			mintedAtMs: yield* Clock.currentTimeMillis,
			permissions: decoded.permissions,
		}
		if (Number.isFinite(minted.expiresAtMs)) {
			yield* installationTokens.set(externalInstallationId, minted, minted.expiresAtMs)
		}
		return minted
	})

	// Return a cached token if it's still good, so we don't re-mint per repo. A hit only marks the caller's span.
	const installationToken = Effect.fnUntraced(function* (externalInstallationId: string) {
		const cached = yield* installationTokens.get(
			externalInstallationId,
			INSTALLATION_TOKEN_EXPIRY_SKEW_MS,
		)
		if (Option.isNone(cached)) return yield* mintToken(externalInstallationId)
		yield* Effect.annotateCurrentSpan({ "vcs.provider.token_cache": "hit" })
		return cached.value
	})

	const mintInstallationToken = (externalInstallationId: string) =>
		installationToken(externalInstallationId).pipe(Effect.map((minted) => minted.token))

	// Job logs need `actions: read`. An installation that has not accepted it gets a 403 on
	// every log download, so callers skip the download. No permissions listed: assume granted.
	const grants =
		(permission: string) =>
		({ permissions }: InstallationToken) =>
			permissions === undefined ||
			permissions[permission] === "read" ||
			permissions[permission] === "write"
	const canRead = (granted: (token: InstallationToken) => boolean) =>
		Effect.fnUntraced(function* (externalInstallationId: string) {
			const token = yield* installationToken(externalInstallationId)
			const now = yield* Clock.currentTimeMillis
			if (granted(token) || N.subtract(now, token.mintedAtMs) < PERMISSION_DENIAL_RECHECK_MS) {
				return granted(token)
			}
			yield* installationTokens.remove(externalInstallationId)
			const refreshed = yield* installationToken(externalInstallationId)
			return granted(refreshed)
		})
	const canReadActions = canRead(grants("actions"))
	// Rule insights need repository `administration: read`.
	const canReadAdministration = canRead(grants("administration"))

	const authedGet = (
		_config: ResolvedAppConfig,
		token: string,
		url: string,
		accept = "application/vnd.github+json",
	) => tokenCall(token, { url, accept, errorMessage: `GitHub request failed: ${url}` }, true)

	// The billing report needs organization "Administration: read", which a token lists as
	// `organization_administration`.
	const grantsBillingRead = grants("organization_administration")

	// A token minted before the organization accepted the permission never gains it, so one
	// that lacks it is minted again, unless it is so new that it shows what is accepted now.
	const billingToken = Effect.fnUntraced(function* (externalInstallationId: string) {
		const cached = yield* installationToken(externalInstallationId)
		const now = yield* Clock.currentTimeMillis
		if (grantsBillingRead(cached) || N.subtract(now, cached.mintedAtMs) < BILLING_PERMISSION_RECHECK_MS) {
			return cached
		}
		yield* installationTokens.remove(externalInstallationId)
		return yield* installationToken(externalInstallationId)
	})

	/** A write is sent once (a DELETE may repeat); `retry` marks a POST that only reads, like a GraphQL query. */
	const authedSend = (
		method: "POST" | "PUT" | "PATCH" | "DELETE",
		token: string,
		url: string,
		body: unknown,
		context: string,
		retry?: boolean,
	) =>
		tokenCall(
			token,
			{
				method,
				url,
				...Option.match(Option.fromUndefinedOr(body), {
					onNone: () => undefined,
					onSome: (body) => ({ body }),
				}),
				...Option.match(Option.fromUndefinedOr(retry), {
					onNone: () => undefined,
					onSome: (retry) => ({ retry }),
				}),
				errorMessage: `${context} failed`,
			},
			// A renamed repository answers a write with a same-origin redirect; method and body go along.
			true,
		)

	/** POST or PATCH a JSON body and decode the answer, failing repository-scoped. */
	const sendJson = <A>(
		externalInstallationId: string,
		method: "POST" | "PATCH",
		url: (config: ResolvedAppConfig) => string,
		body: unknown,
		context: string,
		schema: Schema.Decoder<A>,
	) =>
		Effect.gen(function* () {
			const config = yield* resolveConfig
			const token = yield* mintInstallationToken(externalInstallationId)
			const response = yield* authedSend(method, token, url(config), body, context)
			if (!isOk(response)) return yield* failure(response, context, "repository")
			const payloadJson = yield* parseJson(response, context)
			return yield* Schema.decodeEffect(schema)(payloadJson).pipe(
				Effect.mapError(
					(cause) => new GithubAppError({ message: `Unexpected ${context} payload`, cause }),
				),
			)
		})

	return {
		resolveConfig,
		mintAppJwt,
		mintInstallationToken,
		canReadAdministration,
		canReadActions,
		billingToken,
		grantsBillingRead,
		authedGet,
		authedSend,
		sendJson,
		githubHttp,
		apiHeaders,
		answerOf,
		send,
		tokenCall,
		evictIfRejected,
		sameOriginRedirect,
	}
}

export type GithubTransport = ReturnType<typeof makeGithubTransport>

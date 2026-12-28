// BOUNDARY: This module owns unparsed Worker env values for self service-binding hops and narrows them before use.
/**
 * Cloudflare places only fetch handlers, so a cron fire or a queue batch runs wherever it lands,
 * far from the database and the warehouse. A Worker hands that work to its own placed fetch handler
 * over a self service binding, authenticated with a per-Worker random secret (`makeRandom`) and
 * refusing any request arriving from the internet (`cf-connecting-ip`).
 */
import { createHash, timingSafeEqual } from "node:crypto"
import type { Fetcher } from "@cloudflare/workers-types"
import * as Cloudflare from "@alchemy.run/cloudflare"
import {
	Number as Num,
	Array as Arr,
	Config,
	Effect,
	Option,
	Predicate,
	Record as Rec,
	Redacted,
	Schema,
	Stream,
	String as Str,
} from "effect"
import {
	HttpClient,
	type HttpClientError,
	HttpClientRequest,
	type HttpClientResponse,
	HttpServerRequest,
} from "effect/http"
import { workerEnvLayer } from "./worker-runtime.ts"

/** Enough of a failed answer's body to name the failure, not enough to flood a log line. */
export const MAX_HOP_FAILURE_BODY_CHARS = 300

const digest = (value: string) => createHash("sha256").update(value, "utf8").digest()

const secretsEqual = (provided: string, expected: string): boolean =>
	timingSafeEqual(digest(provided), digest(expected))

/** Constant-time check of an `Authorization: Bearer <token>` header against a Worker hop secret. */
export const isValidHopBearer = (
	authorizationHeader: string | undefined,
	expectedSecret: string | undefined,
): boolean => {
	if (!expectedSecret || authorizationHeader === undefined) return false
	const space = Str.indexOf(" ")(authorizationHeader)
	if (Option.isNone(space)) return false
	const scheme = Str.slice(0, space.value)(authorizationHeader)
	if (Str.toLowerCase(scheme) !== "bearer") return false
	const token = Str.trim(Str.slice(Num.increment(space.value))(authorizationHeader))
	return token.length > 0 && secretsEqual(token, expectedSecret)
}

const isFetcher = (value: unknown): value is Fetcher =>
	typeof value === "object" && value !== null && "fetch" in value && typeof value.fetch === "function"

/** Surfaces a 3xx as the response instead of following it, so the bearer never leaves the hop. */
const withManualRedirects = (binding: Fetcher): Fetcher => ({
	fetch: (input, init) => binding.fetch(input, { ...init, redirect: "manual" }),
	connect: (address, options) => binding.connect(address, options),
})

/** The self service binding `name` declared in the Worker's props, if this env has it. */
export const selfFetcher = (env: Record<string, unknown>, name: string): Option.Option<Fetcher> => {
	const binding = env[name]
	return isFetcher(binding) ? Option.some(withManualRedirects(binding)) : Option.none()
}

/** The secret `name` as this invocation's env says; unreadable reads as unset. */
export const workerSecretFor = (env: Record<string, unknown>, name: string) =>
	Config.option(Config.Redacted(name)).pipe(
		Effect.map(Option.map(Redacted.value)),
		Effect.orElseSucceed(() => Option.none<string>()),
		// The invocation's env is the boundary this config belongs to.
		// oxlint-disable-next-line effecttsgo/strict-effect-provide
		Effect.provide(workerEnvLayer(env)),
	)

/**
 * The rejected fetch's own words: the client error's message is only its fixed transport text, and
 * the binding's failure arrives wrapped as a server error inside it, so read the innermost cause.
 */
export const thrownMessage = (error: HttpClientError.HttpClientError): string => {
	const messageOf = (value: unknown, depth: number): string | undefined =>
		depth < 8 && Predicate.hasProperty(value, "cause") && value.cause !== undefined
			? messageOf(value.cause, Num.increment(depth))
			: value instanceof Error
				? value.message
				: typeof value === "string"
					? value
					: undefined
	return messageOf(error, 0) ?? error.message
}

/** Reads only up to `maxChars` of an error response body so large error pages never buffer whole. */
export const readBoundedFailureBody = (
	response: HttpClientResponse.HttpClientResponse,
	maxChars: number = MAX_HOP_FAILURE_BODY_CHARS,
): Effect.Effect<string> =>
	response.stream.pipe(
		Stream.decodeText(),
		Stream.scan(
			() => "",
			(head: string, text: string) => `${head}${text}`,
		),
		Stream.takeUntil((head) => head.length >= maxChars),
		Stream.runLast,
		Effect.map((head) => Str.slice(0, maxChars)(Str.trim(Option.getOrElse(head, () => "")))),
		Effect.orElseSucceed(() => ""),
	)

export type SelfHopUnavailableReason =
	| "no-binding"
	| "no-token"
	| "not-started"
	| "refused-400"
	| "refused-401"
	| "refused-404"

/** The work did not run in the placed handler, so the caller may safely run it inline. */
export class SelfHopUnavailable extends Schema.TaggedError<SelfHopUnavailable>()(
	"@maple/infra/SelfHopUnavailable",
	{
		message: Schema.String,
		reason: Schema.Literals([
			"no-binding",
			"no-token",
			"not-started",
			"refused-400",
			"refused-401",
			"refused-404",
		]),
	},
) {}

/** The hop failed after the callee may have started; callers must not blindly rerun inline. */
export class SelfHopTransportError extends Schema.TaggedError<SelfHopTransportError>()(
	"@maple/infra/SelfHopTransportError",
	{
		message: Schema.String,
		failure: Schema.String,
		cause: Schema.optionalKey(Schema.Defect()),
	},
) {}

/** A request to a self-hop route that the handler refuses before running any work. */
export class SelfHopRefused extends Schema.TaggedError<SelfHopRefused>()("@maple/infra/SelfHopRefused", {
	message: Schema.String,
	status: Schema.Literals([400, 401, 404]),
}) {}

export interface DispatchSelfHopOptions {
	readonly env: Record<string, unknown>
	readonly bindingName: string
	readonly secretName: string
	readonly request: HttpClientRequest.HttpClientRequest
	/**
	 * Statuses meaning the handler refused before running work, mapped to `SelfHopUnavailable`.
	 * Defaults to `[400, 401, 404]`.
	 */
	readonly refusedStatuses?: ReadonlyArray<400 | 401 | 404>
}

/** Cloudflare gave up while loading the callee's script, so no handler of it ran. */
const NEVER_STARTED = /^Script startup exceeded CPU time limit/

const DEFAULT_REFUSED_STATUSES: ReadonlyArray<400 | 401 | 404> = [400, 401, 404]

const refusedReason = (status: 400 | 401 | 404): SelfHopUnavailableReason =>
	status === 400 ? "refused-400" : status === 401 ? "refused-401" : "refused-404"

/**
 * Sends `request` to this Worker's own placed fetch handler over `bindingName`, authenticated with
 * the per-Worker secret `secretName`. Fails with `SelfHopUnavailable` when nothing ran there.
 */
export const dispatchSelfHop = Effect.fnUntraced(function* ({
	env,
	bindingName,
	secretName,
	request,
	refusedStatuses = DEFAULT_REFUSED_STATUSES,
}: DispatchSelfHopOptions) {
	const binding = selfFetcher(env, bindingName)
	const token = yield* workerSecretFor(env, secretName)
	if (Option.isNone(binding)) {
		return yield* new SelfHopUnavailable({
			message: "No self service binding",
			reason: "no-binding",
		})
	}
	if (Option.isNone(token)) {
		return yield* new SelfHopUnavailable({
			message: "No hop secret",
			reason: "no-token",
		})
	}
	const client = Cloudflare.toHttpClient(Cloudflare.fromCloudflareFetcher(binding.value))
	const response = yield* HttpClient.execute(HttpClientRequest.bearerToken(request, token.value)).pipe(
		Effect.provideService(HttpClient.HttpClient, client),
		Effect.mapError((cause) => {
			const failure = thrownMessage(cause)
			return NEVER_STARTED.test(failure)
				? new SelfHopUnavailable({ message: failure, reason: "not-started" })
				: new SelfHopTransportError({ message: "Placed self-hop request failed", failure, cause })
		}),
	)
	const refused = Arr.findFirst(refusedStatuses, (status) => response.status === status)
	if (Option.isSome(refused)) {
		return yield* new SelfHopUnavailable({
			message: `Placed self-hop refused with ${refused.value}`,
			reason: refusedReason(refused.value),
		})
	}
	return response
})

export interface AuthorizeSelfHopOptions {
	readonly env: Record<string, unknown>
	readonly secretName: string
	readonly cfConnectingIp: string | null | undefined
	readonly authorization: string | null | undefined
	readonly method?: string
	readonly expectedMethod?: string
	readonly pathname?: string
	readonly expectedPath?: string
}

/**
 * Validates that a request arrived over the self binding with this Worker's own hop secret.
 * Requests from the internet (stamped by Cloudflare with `cf-connecting-ip`) are refused with 404
 * before the bearer is checked, as if the internal route were absent.
 */
export const authorizeSelfHop = Effect.fnUntraced(function* ({
	env,
	secretName,
	cfConnectingIp,
	authorization,
	method,
	expectedMethod,
	pathname,
	expectedPath,
}: AuthorizeSelfHopOptions) {
	if (
		(expectedMethod !== undefined && method !== expectedMethod) ||
		(expectedPath !== undefined && pathname !== expectedPath)
	) {
		return yield* new SelfHopRefused({ message: "Not the internal hop route", status: 404 })
	}
	// A 404, as if the route were absent; a binding call refused this way still runs inline.
	if (cfConnectingIp !== undefined && cfConnectingIp !== null) {
		return yield* new SelfHopRefused({ message: "Not found", status: 404 })
	}
	const hopSecret = yield* workerSecretFor(env, secretName)
	const authorized = Option.match(hopSecret, {
		onNone: () => false,
		onSome: (expected) => isValidHopBearer(authorization ?? undefined, expected),
	})
	if (!authorized) {
		return yield* new SelfHopRefused({ message: "Missing or invalid hop secret", status: 401 })
	}
})

/** {@link authorizeSelfHop} for a Web `Request` (cron Workers using `Cloudflare.Request`). */
export const authorizeWebSelfHop = (
	request: Request,
	options: {
		readonly env: Record<string, unknown>
		readonly secretName: string
		readonly expectedMethod?: string
		readonly expectedPath?: string
	},
) =>
	authorizeSelfHop({
		env: options.env,
		secretName: options.secretName,
		cfConnectingIp: request.headers.get("cf-connecting-ip"),
		authorization: request.headers.get("authorization"),
		method: request.method,
		pathname: new URL(request.url).pathname,
		...Option.match(Option.fromUndefinedOr(options.expectedMethod), {
			onNone: () => undefined,
			onSome: (expectedMethod) => ({ expectedMethod }),
		}),
		...Option.match(Option.fromUndefinedOr(options.expectedPath), {
			onNone: () => undefined,
			onSome: (expectedPath) => ({ expectedPath }),
		}),
	})

/** {@link authorizeSelfHop} for an Effect `HttpServerRequest` (Workers using `HttpServerRequest`). */
export const authorizeServerSelfHop = (
	request: HttpServerRequest.HttpServerRequest,
	options: {
		readonly env: Record<string, unknown>
		readonly secretName: string
		readonly expectedMethod?: string
		readonly expectedPath?: string
	},
) => {
	const pathname = Option.getOrUndefined(
		Option.map(HttpServerRequest.toURL(request), (url) => url.pathname),
	)
	return authorizeSelfHop({
		env: options.env,
		secretName: options.secretName,
		cfConnectingIp: request.headers["cf-connecting-ip"],
		authorization: request.headers["authorization"],
		method: request.method,
		...Option.match(Option.fromUndefinedOr(pathname), {
			onNone: () => undefined,
			onSome: (pathname) => ({ pathname }),
		}),
		...Option.match(Option.fromUndefinedOr(options.expectedMethod), {
			onNone: () => undefined,
			onSome: (expectedMethod) => ({ expectedMethod }),
		}),
		...Option.match(Option.fromUndefinedOr(options.expectedPath), {
			onNone: () => undefined,
			onSome: (expectedPath) => ({ expectedPath }),
		}),
	})
}

/** Failure returned by {@link dispatchPlacedTick} when the placed tick did not answer 204. */
export class SelfHopTickError extends Schema.TaggedError<SelfHopTickError>()(
	"@maple/infra/SelfHopTickError",
	{
		message: Schema.String,
		status: Schema.optionalKey(Schema.Number),
		ray: Schema.optionalKey(Schema.String),
		body: Schema.optionalKey(Schema.String),
		failure: Schema.optionalKey(Schema.String),
		cause: Schema.optionalKey(Schema.Defect()),
	},
) {}

export interface DispatchPlacedTickOptions {
	readonly env: Record<string, unknown>
	readonly bindingName: string
	readonly secretName: string
	readonly tickUrl: string
	readonly spanPrefix: string
	readonly tickLabel: string
	readonly cron: string
	readonly lane: string
	readonly extraParams?: Readonly<Record<string, string>>
}

/**
 * Shared placed-tick self-hop dispatcher for cron Workers (`alerting`, `pollers`).
 * Succeeds on 204, fails with `SelfHopUnavailable` when nothing ran in the placed handler,
 * or fails with `SelfHopTickError` after recording bounded diagnostic span attributes.
 */
export const dispatchPlacedTick = Effect.fnUntraced(function* (options: DispatchPlacedTickOptions) {
	yield* Effect.annotateCurrentSpan(`maple.${options.spanPrefix}.lane`, options.lane)
	let request = HttpClientRequest.post(options.tickUrl).pipe(
		HttpClientRequest.setUrlParam("cron", options.cron),
		HttpClientRequest.setUrlParam("lane", options.lane),
	)
	if (options.extraParams !== undefined) {
		for (const [key, value] of Rec.toEntries(options.extraParams)) {
			request = HttpClientRequest.setUrlParam(request, key, value)
		}
	}
	const response = yield* dispatchSelfHop({
		env: options.env,
		bindingName: options.bindingName,
		secretName: options.secretName,
		request,
		refusedStatuses: [401, 404],
	}).pipe(
		Effect.catchTag("@maple/infra/SelfHopTransportError", (error) =>
			Effect.annotateCurrentSpan(`maple.${options.spanPrefix}.tick_failure`, error.failure).pipe(
				Effect.andThen(
					Effect.fail(
						new SelfHopTickError({
							message: `Placed ${options.tickLabel} request failed`,
							failure: error.failure,
							...Option.match(Option.fromUndefinedOr(error.cause), {
								onNone: () => undefined,
								onSome: (cause) => ({ cause }),
							}),
						}),
					),
				),
			),
		),
	)
	if (response.status === 204) return
	const ray = response.headers["cf-ray"]
	const body = yield* readBoundedFailureBody(response)
	yield* Effect.annotateCurrentSpan({
		"http.response.status_code": response.status,
		...Option.match(Option.fromUndefinedOr(ray), {
			onNone: () => undefined,
			onSome: (ray) => ({ [`maple.${options.spanPrefix}.tick_ray`]: ray }),
		}),
		...(body === "" ? undefined : { [`maple.${options.spanPrefix}.tick_body`]: body }),
	})
	return yield* new SelfHopTickError({
		message: `Placed ${options.tickLabel} answered ${response.status}`,
		status: response.status,
		...Option.match(Option.fromUndefinedOr(ray), { onNone: () => undefined, onSome: (ray) => ({ ray }) }),
		...(body === "" ? undefined : { body }),
	})
})

export interface AuthorizePlacedTickOptions<Lane extends string> {
	readonly env: Record<string, unknown>
	readonly secretName: string
	readonly expectedPath: string
	readonly isLaneOf: (cron: string, lane: string) => lane is Lane
}

/** Validates a placed-tick request against self-hop auth and the Worker's cron/lane schedule. */
export const authorizePlacedTick = <Lane extends string>(
	request: Request,
	options: AuthorizePlacedTickOptions<Lane>,
) =>
	Effect.gen(function* () {
		yield* authorizeWebSelfHop(request, {
			env: options.env,
			secretName: options.secretName,
			expectedMethod: "POST",
			expectedPath: options.expectedPath,
		})
		const url = new URL(request.url)
		const cron = url.searchParams.get("cron")
		const lane = url.searchParams.get("lane")
		if (cron === null || lane === null || !options.isLaneOf(cron, lane)) {
			return yield* new SelfHopRefused({ message: "Unknown cron or lane", status: 400 })
		}
		return { cron, lane, url }
	})

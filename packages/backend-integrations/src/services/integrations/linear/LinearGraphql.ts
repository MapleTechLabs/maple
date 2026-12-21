/** One Linear GraphQL call. Linear reports most failures in an `errors` array, so the codes decide, not the status. */
import { IntegrationsRevokedError, IntegrationsUpstreamError } from "@maple/domain/http"
import { Effect, Option, Schema, Array as Arr, String as Str } from "effect"
import type { HttpClient } from "effect/http"
import * as VendorHttp from "@maple/backend-platform/vendor-http"

const LINEAR_API_BASE_URL = "https://api.linear.app"

const REQUEST_TIMEOUT = "8 seconds"

const GraphqlErrorSchema = Schema.Struct({
	message: Schema.String,
	extensions: Schema.optionalKey(
		Schema.Struct({
			code: Schema.optionalKey(Schema.String),
			type: Schema.optionalKey(Schema.String),
			userPresentableMessage: Schema.optionalKey(Schema.String),
		}),
	),
})

const GraphqlEnvelopeSchema = Schema.Struct({
	data: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
	errors: Schema.optionalKey(Schema.Array(GraphqlErrorSchema)),
})

const decodeEnvelope = Schema.decodeUnknownOption(Schema.fromJsonString(GraphqlEnvelopeSchema))
const encodeEnvelope = Schema.encodeSync(Schema.fromJsonString(GraphqlEnvelopeSchema))

export interface LinearGraphqlError {
	readonly message: string
	/** `extensions.code` when Linear sent one, e.g. `ENTITY_NOT_FOUND`. */
	readonly code: string | null
}

export interface LinearGraphqlResult {
	readonly data: unknown
	readonly errors: ReadonlyArray<LinearGraphqlError>
}

const isAuthError = (error: LinearGraphqlError) =>
	error.code === "AUTHENTICATION_ERROR" || /authenticat/i.test(error.message)

/**
 * True when Linear says the entity does not exist (deleted, or never created). Linear answers an
 * unknown id with code `INPUT_ERROR` and "Could not find referenced Issue.", so the message decides.
 */
export const isNotFound = (error: LinearGraphqlError) =>
	error.code === "ENTITY_NOT_FOUND" || /entity not found|could not find referenced/i.test(error.message)

const errorSummary = (errors: ReadonlyArray<LinearGraphqlError>) =>
	Arr.join(
		Arr.map(errors, (error) => error.message),
		"; ",
	)

const envelopeErrors = (body: typeof GraphqlEnvelopeSchema.Type): ReadonlyArray<LinearGraphqlError> =>
	Arr.map(body.errors ?? [], (error) => ({
		message: error.extensions?.userPresentableMessage ?? error.message,
		code: error.extensions?.code ?? null,
	}))

const errorsOf = (text: string) =>
	Option.match(decodeEnvelope(text), { onNone: () => [], onSome: envelopeErrors })

const isRateLimited = (error: LinearGraphqlError) => error.code === "RATELIMITED"

/** Linear sends auth and rate-limit failures as GraphQL errors, often on a 400, so the codes decide. */
const classifyLinear = (refusal: VendorHttp.VendorRefusal): VendorHttp.VendorFailureKind | undefined => {
	const errors = errorsOf(refusal.body)
	if (Arr.some(errors, isAuthError)) return "unauthorized"
	if (Arr.some(errors, isRateLimited)) return "rate_limited"
	return undefined
}

const NOT_FOUND_PHRASE = /entity not found|could not find referenced[^.]*\.?/i

/** Below the kit's 2,000 character cut of a refusal's detail. */
const MAX_DETAIL_CHARS = 1_900

/** A long text cut to 200 characters, keeping the not-found phrase that classifies it. */
const shorten = (text: string) => {
	const hit = NOT_FOUND_PHRASE.exec(text)
	return Str.slice(0, 200)(hit === null ? text : hit[0])
}

type RawError = NonNullable<typeof GraphqlEnvelopeSchema.Type.errors>[number]

/** The codes callers branch on: not found, access, auth and rate limits. */
const CALLER_CODES: ReadonlySet<string> = new Set([
	"ENTITY_NOT_FOUND",
	"FORBIDDEN",
	"AUTHENTICATION_ERROR",
	"RATELIMITED",
])

/** 0: a caller branches on it. 1: some other code. 2: neither. Kept in that order. */
const rankOf = (error: RawError) =>
	CALLER_CODES.has(error.extensions?.code ?? "") ||
	NOT_FOUND_PHRASE.test(error.message) ||
	NOT_FOUND_PHRASE.test(error.extensions?.userPresentableMessage ?? "")
		? 0
		: error.extensions?.code !== undefined
			? 1
			: 2

const compactError = (error: RawError): RawError => ({
	message: shorten(error.message),
	...Option.match(Option.fromUndefinedOr(error.extensions), {
		onNone: () => undefined,
		onSome: (extensions) => ({
			extensions: {
				...Option.match(Option.fromUndefinedOr(extensions.code), {
					onNone: () => undefined,
					onSome: (code) => ({ code }),
				}),
				...Option.match(Option.fromUndefinedOr(extensions.type), {
					onNone: () => undefined,
					onSome: (type) => ({ type }),
				}),
				...Option.match(Option.fromUndefinedOr(extensions.userPresentableMessage), {
					onNone: () => undefined,
					onSome: (userPresentableMessage) => ({
						userPresentableMessage: shorten(userPresentableMessage),
					}),
				}),
			},
		}),
	}),
})

/**
 * The refusal's GraphQL errors, re-encoded without their bulky extensions, read from the whole
 * body before the kit cuts it, so a long "not found" still decodes as an answer. Bounded to five
 * errors, the ones callers branch on first, so the JSON stays whole inside the kit's cut.
 */
const linearDetail = (body: string) =>
	Option.match(decodeEnvelope(body), {
		onNone: () => undefined,
		onSome: (envelope) => {
			const errors = envelope.errors ?? []
			if (errors.length === 0) return undefined
			const ordered = [
				...Arr.filter(errors, (error) => rankOf(error) === 0),
				...Arr.filter(errors, (error) => rankOf(error) === 1),
				...Arr.filter(errors, (error) => rankOf(error) === 2),
			]
			// The most errors whose encoding fits inside the kit's cut, so the JSON always stays whole.
			const kept = Arr.map(Arr.take(ordered, 5), compactError)
			return Option.getOrElse(
				Arr.findFirst(Arr.reverse(Arr.range(1, kept.length)), (count) => {
					const encoded = encodeEnvelope({ errors: Arr.take(kept, count) })
					return encoded.length <= MAX_DETAIL_CHARS ? Option.some(encoded) : Option.none()
				}),
				() => undefined,
			)
		},
	})

const revoked = () =>
	new IntegrationsRevokedError({ message: "Linear rejected the access token. Reconnect Linear." })
const rateLimited = () => new IntegrationsUpstreamError({ message: "Linear rate limit reached", status: 429 })

/** A query reads only, so a passing 5xx may send it again; a mutation is sent once. */
const isQueryDocument = (query: string) => /^\s*(query\b|\{)/.test(query)

/**
 * A refusal as the caller sees it: a rejected token fails `IntegrationsRevokedError`, and GraphQL
 * errors on a 4xx come back as a result, so a caller can treat "not found" as an answer.
 */
const fromRefusal = (
	error: VendorHttp.VendorHttpError,
): Effect.Effect<LinearGraphqlResult, IntegrationsRevokedError | IntegrationsUpstreamError> => {
	switch (error.kind) {
		case "unauthorized":
			return Effect.fail(revoked())
		case "rate_limited":
			return Effect.fail(rateLimited())
		case "timeout":
			return Effect.fail(new IntegrationsUpstreamError({ message: "Linear API request timed out" }))
		case "forbidden":
		case "not_found":
		case "upstream":
		case "invalid_response": {
			if (error.status === undefined)
				return Effect.fail(
					new IntegrationsUpstreamError({ message: `Linear API request failed: ${error.message}` }),
				)
			const envelope = decodeEnvelope(error.detail ?? error.body ?? "")
			if (Option.isSome(envelope) && (envelope.value.errors ?? []).length > 0)
				return Effect.succeed({
					data: envelope.value.data ?? null,
					errors: envelopeErrors(envelope.value),
				})
			return Effect.fail(
				new IntegrationsUpstreamError({
					message: `Linear API returned ${error.status}`,
					status: error.status,
				}),
			)
		}
	}
}

export const linearGraphql = Effect.fn("Linear.graphql")(function* (
	httpClient: HttpClient.HttpClient,
	accessToken: string,
	operationName: string,
	query: string,
	variables: Record<string, unknown> = {},
): Effect.fn.Return<LinearGraphqlResult, IntegrationsRevokedError | IntegrationsUpstreamError> {
	yield* Effect.annotateCurrentSpan("maple.linear.operation", operationName)
	const client = VendorHttp.make({
		httpClient,
		peerService: "linear",
		baseUrl: LINEAR_API_BASE_URL,
		auth: VendorHttp.bearer(accessToken),
		headers: { accept: "application/json" },
		classify: classifyLinear,
		detail: linearDetail,
		toError: (error: VendorHttp.VendorHttpError) => error,
		timeout: REQUEST_TIMEOUT,
	})
	const sent = client.text({
		method: "POST",
		path: "/graphql",
		body: { operationName, query, variables },
		operation: operationName,
		retry: isQueryDocument(query),
	})
	return yield* Effect.matchEffect(sent, {
		onFailure: fromRefusal,
		onSuccess: (
			text,
		): Effect.Effect<LinearGraphqlResult, IntegrationsRevokedError | IntegrationsUpstreamError> =>
			Option.match(decodeEnvelope(text), {
				onNone: () =>
					Effect.fail(
						new IntegrationsUpstreamError({ message: "Linear API returned an unreadable body" }),
					),
				onSome: (body) => {
					const errors = envelopeErrors(body)
					if (Arr.some(errors, isAuthError)) return Effect.fail(revoked())
					if (Arr.some(errors, isRateLimited)) return Effect.fail(rateLimited())
					return Effect.succeed({ data: body.data ?? null, errors })
				},
			}),
	})
})

/** Decode `data` with `schema`, failing on any GraphQL error. */
export const linearData =
	<S extends Schema.Top>(schema: S, operationName: string) =>
	(
		result: LinearGraphqlResult,
	): Effect.Effect<S["Type"], IntegrationsUpstreamError, S["DecodingServices"]> =>
		result.errors.length > 0
			? Effect.fail(
					new IntegrationsUpstreamError({
						message: `Linear ${operationName} failed: ${errorSummary(result.errors)}`,
					}),
				)
			: Schema.decodeUnknownEffect(schema)(result.data).pipe(
					Effect.mapError(
						() =>
							new IntegrationsUpstreamError({
								message: `Linear ${operationName} returned an unexpected payload`,
							}),
					),
				)

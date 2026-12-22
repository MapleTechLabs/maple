import { Array as Arr, DateTime, Option, Predicate, Record, Schema, String as Str } from "effect"

/** Recovery actions understood by both the HTTP boundary and Maple clients. */
export const HttpErrorRecovery = Schema.Literals([
	"none",
	"fix_request",
	"reauthenticate",
	"request_access",
	"reconnect",
	"refresh",
	"retry",
	"contact_support",
])
export type HttpErrorRecovery = typeof HttpErrorRecovery.Type

/** Closed public category shared by HTTP errors and every Maple client. */
export const PublicHttpErrorType = Schema.Literals([
	"invalid_request_error",
	"authentication_error",
	"payment_error",
	"permission_error",
	"not_found_error",
	"conflict_error",
	"rate_limit_error",
	"api_error",
])
export type PublicHttpErrorType = typeof PublicHttpErrorType.Type

export type HttpErrorRetry = "never" | "backoff" | "after"
export type PublicHttpErrorStatus =
	| 400
	| 401
	| 402
	| 403
	| 404
	| 409
	| 413
	| 422
	| 429
	| 500
	| 502
	| 503
	| 504
export type PublicHttpErrorTag = `@maple/http/${string}`

export type PublicHttpErrorTypeForStatus<Status extends PublicHttpErrorStatus> = Status extends
	| 400
	| 413
	| 422
	? "invalid_request_error"
	: Status extends 401
		? "authentication_error"
		: Status extends 402
			? "payment_error"
			: Status extends 403
				? "permission_error"
				: Status extends 404
					? "not_found_error"
					: Status extends 409
						? "conflict_error"
						: Status extends 429
							? "rate_limit_error"
							: "api_error"

/** The public representation every self-describing HTTP error exposes itself. */
export interface PublicHttpErrorBody<Tag extends string, Status extends PublicHttpErrorStatus> {
	readonly _tag: Tag
	readonly type: PublicHttpErrorTypeForStatus<Status>
	readonly code: string
	readonly title: string
	readonly message: string
	readonly retryable: boolean
	readonly recovery: HttpErrorRecovery
	readonly retry_after_seconds?: number
	readonly retry_at?: string
	readonly param?: string
	readonly details?: PublicHttpErrorDetails
}

/** Scalar error fields a policy publishes by name; never causes, bodies or secrets. */
export type PublicHttpErrorDetails = { readonly [key: string]: string | number | boolean }

const publicHttpErrorBodyFields = {
	code: Schema.String.annotate({
		description: "Stable public category for presentation; branch on `_tag` for the exact failure.",
	}),
	title: Schema.String.annotate({
		description: "Short, human-readable heading suitable for an error state or toast.",
	}),
	message: Schema.String.annotate({
		description: "Human-readable explanation for people, not programmatic branching.",
	}),
	retryable: Schema.Boolean.annotate({
		description: "Whether the same logical request can plausibly succeed later.",
	}),
	recovery: HttpErrorRecovery.annotate({
		description: "Recommended next action for an API client or person.",
	}),
	retry_after_seconds: Schema.optionalKey(
		Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)).annotate({
			description: "Minimum delay before retrying, mirrored in the Retry-After header.",
		}),
	),
	retry_at: Schema.optionalKey(
		Schema.String.check(
			Schema.makeFilter((value: string) => Option.isSome(DateTime.make(value)), {
				description: "Expected an ISO date-time string",
			}),
		).annotate({ description: "Absolute ISO-8601 time at which a retry may succeed." }),
	),
	param: Schema.optionalKey(
		Schema.String.annotate({ description: "Request parameter associated with the failure." }),
	),
	details: Schema.optionalKey(
		Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean])).annotate({
			description: "Safe, failure-specific values, such as an upstream provider's HTTP status.",
		}),
	),
}

/**
 * Build the one public error body contract with either broad or literal tag/type schemas.
 * Runtime decoding and endpoint-specific OpenAPI branches share these fields so they cannot drift.
 */
export const makePublicHttpErrorBodySchema = <Tag extends string, Type extends PublicHttpErrorType>(
	tag: Schema.Codec<Tag, Tag>,
	type: Schema.Codec<Type, Type>,
) =>
	Schema.Struct({
		_tag: tag,
		type,
		...publicHttpErrorBodyFields,
	})

/**
 * Build an endpoint-specific body schema from the same policy that materializes
 * the runtime body. Static policy fields become literals in OpenAPI; dynamic
 * fields stay broad because their value depends on the error instance.
 */
export const makeExactPublicHttpErrorBodySchema = <
	Error extends PublicTaggedError,
	Tag extends string,
	Type extends PublicHttpErrorType,
	Status extends PublicHttpErrorStatus,
>(
	tag: Schema.Codec<Tag, Tag>,
	type: Schema.Codec<Type, Type>,
	policy: PublicHttpErrorPolicy<Error, Status>,
	detailFields?: Schema.Struct.Fields,
) =>
	Schema.Struct({
		_tag: tag,
		type,
		...publicHttpErrorBodyFields,
		code: typeof policy.code === "string" ? Schema.Literal(policy.code) : publicHttpErrorBodyFields.code,
		title:
			typeof policy.title === "string" ? Schema.Literal(policy.title) : publicHttpErrorBodyFields.title,
		message:
			policy.exposure === "redacted" && typeof policy.message === "string"
				? Schema.Literal(policy.message)
				: publicHttpErrorBodyFields.message,
		retryable: Schema.Literal(policy.retry !== "never"),
		recovery: Schema.Literal(policy.recovery),
		// Only errors with a `publicDetails` allowlist ever send `details`.
		...Option.match(Option.fromUndefinedOr(detailFields), {
			onNone: () => undefined,
			onSome: (detailFields) => ({ details: Schema.optionalKey(Schema.Struct(detailFields)) }),
		}),
	})

/** Runtime contract for a public error body when its exact tag/status are not known statically. */
export const PublicHttpErrorBodySchema = makePublicHttpErrorBodySchema(
	Schema.String.check(Schema.isPattern(/^@maple\//u)),
	PublicHttpErrorType,
)
export type AnyPublicHttpErrorBody = typeof PublicHttpErrorBodySchema.Type

type ErrorValue<Error, Value> = Value | ((error: Error) => Value)

interface PublicHttpErrorPolicyBase<Error, Status extends PublicHttpErrorStatus> {
	readonly status: Status
	readonly code: ErrorValue<Error, string>
	readonly title: ErrorValue<Error, string>
	readonly param?: ErrorValue<Error, string | undefined>
	readonly retryAfterSeconds?: ErrorValue<Error, number | undefined>
	readonly retryAt?: ErrorValue<Error, string | undefined>
	/**
	 * Allowlist of scalar fields published under `details`, as wire key to field name.
	 * Every other field stays server-side whatever the exposure.
	 */
	readonly publicDetails?: { readonly [wireKey: string]: Exclude<keyof Error, "message" | "_tag"> & string }
}

type PublicHttpRetryPolicy =
	| {
			readonly retry: "never"
			readonly recovery: Exclude<HttpErrorRecovery, "retry">
	  }
	| {
			readonly retry: Exclude<HttpErrorRetry, "never">
			readonly recovery: "retry"
	  }

type PublicHttpMessagePolicy<Error> =
	| {
			readonly exposure: "public_message"
			/** Reasons published after the message, for an error whose message is only a headline. */
			readonly messageDetails?: (error: Error) => ReadonlyArray<string>
	  }
	| {
			readonly exposure: "redacted"
			readonly message: ErrorValue<Error, string>
	  }

/** Public HTTP presentation owned by the tagged error class itself. */
export type PublicHttpErrorPolicy<Error, Status extends PublicHttpErrorStatus> = PublicHttpErrorPolicyBase<
	Error,
	Status
> &
	PublicHttpRetryPolicy &
	PublicHttpMessagePolicy<Error>

/** Type-level and runtime link from an error to its class-owned HTTP definition. */
export const PublicHttpErrorPolicyTypeId: unique symbol = Symbol.for("@maple/http/PublicHttpErrorPolicy")

export interface PublicHttpErrorDefinition<Tag extends string, Status extends PublicHttpErrorStatus> {
	readonly tag: Tag
	readonly status: Status
}

export interface WithPublicHttpErrorPolicy<Tag extends string, Status extends PublicHttpErrorStatus> {
	readonly [PublicHttpErrorPolicyTypeId]: PublicHttpErrorDefinition<Tag, Status>
	/** Public HTTP body read directly by the endpoint error schema during encoding. */
	readonly error: PublicHttpErrorBody<Tag, Status>
}

export interface PublicTaggedError {
	readonly _tag: string
	readonly message: string
}

export type SelfDescribingHttpError = PublicTaggedError &
	WithPublicHttpErrorPolicy<string, PublicHttpErrorStatus>

export type PublicHttpErrorStatusOf<Error extends WithPublicHttpErrorPolicy<string, PublicHttpErrorStatus>> =
	Error[typeof PublicHttpErrorPolicyTypeId]["status"]

export interface PublicHttpErrorClassDefinition<
	Error extends PublicTaggedError,
	Tag extends string,
	Status extends PublicHttpErrorStatus,
> {
	readonly tag: Tag
	readonly policy: PublicHttpErrorPolicy<Error, Status>
	/** Wire schemas for `policy.publicDetails`, keyed by wire key. */
	readonly detailFields?: Schema.Struct.Fields
}

export interface SelfDescribingHttpErrorClass<Error extends SelfDescribingHttpError> extends Function {
	readonly [PublicHttpErrorPolicyTypeId]: PublicHttpErrorClassDefinition<
		Error,
		Error["_tag"],
		PublicHttpErrorStatusOf<Error>
	>
}

/**
 * Define a Schema tagged error whose HTTP status and safe public presentation
 * live on the error class. The brand keeps the policy available to TypeScript;
 * the static symbol makes the same policy available to the v2 serializer.
 */
export const HttpTaggedError =
	<Self>() =>
	<
		const Tag extends PublicHttpErrorTag,
		const Fields extends Schema.Struct.Fields,
		const Policy extends PublicHttpErrorPolicy<
			Schema.Struct.Type<Fields> & PublicTaggedError,
			PublicHttpErrorStatus
		>,
	>(
		tag: Tag,
		fields: Fields,
		policy: Policy,
	) => {
		const ErrorClass = Schema.TaggedError<Self, WithPublicHttpErrorPolicy<Tag, Policy["status"]>>()(
			tag,
			fields,
			{ httpApiStatus: policy.status },
		)
		// SAFETY: the generated TaggedError class is extended only to add the self-describing HTTP error view.
		const SelfDescribingErrorClass = class extends (ErrorClass as unknown as new (
			...args: Array<unknown>
		) => SelfDescribingHttpError) {
			override readonly error: PublicHttpErrorBody<string, PublicHttpErrorStatus> =
				publicHttpErrorBody(this)
		} as unknown as typeof ErrorClass

		const definition =
			policy.publicDetails === undefined
				? { tag, policy }
				: { tag, policy, detailFields: Record.map(policy.publicDetails, (field) => fields[field]) }
		return Object.assign(SelfDescribingErrorClass, {
			[PublicHttpErrorPolicyTypeId]: definition,
		} as const)
	}

export const publicHttpErrorPolicy = <Error extends SelfDescribingHttpError>(
	error: Error,
): PublicHttpErrorPolicy<Error, PublicHttpErrorStatusOf<Error>> =>
	publicHttpErrorDefinitionFor<Error>(error.constructor).policy

export function publicHttpErrorDefinitionFor<Error extends SelfDescribingHttpError>(
	errorClass: Function,
): PublicHttpErrorClassDefinition<Error, Error["_tag"], PublicHttpErrorStatusOf<Error>>
export function publicHttpErrorDefinitionFor<Error extends PublicTaggedError>(
	errorClass: Function,
): PublicHttpErrorClassDefinition<Error, Error["_tag"], PublicHttpErrorStatus>
export function publicHttpErrorDefinitionFor<Error extends PublicTaggedError>(
	errorClass: Function,
): PublicHttpErrorClassDefinition<Error, Error["_tag"], PublicHttpErrorStatus> {
	const definition = (
		errorClass as {
			readonly [PublicHttpErrorPolicyTypeId]?: PublicHttpErrorClassDefinition<
				Error,
				Error["_tag"],
				PublicHttpErrorStatus
			>
		}
	)[PublicHttpErrorPolicyTypeId]
	if (definition === undefined) throw new Error(`No public HTTP policy registered for ${errorClass.name}`)
	return definition
}

const resolve = <Error, Value>(value: Value | ((error: Error) => Value), error: Error): Value =>
	typeof value === "function" ? (value as (error: Error) => Value)(error) : value

export const publicHttpErrorTypeForStatus = <const Status extends PublicHttpErrorStatus>(
	status: Status,
): PublicHttpErrorTypeForStatus<Status> => {
	switch (status) {
		case 400:
		case 413:
		case 422:
			return "invalid_request_error" as PublicHttpErrorTypeForStatus<Status>
		case 401:
			return "authentication_error" as PublicHttpErrorTypeForStatus<Status>
		case 402:
			return "payment_error" as PublicHttpErrorTypeForStatus<Status>
		case 403:
			return "permission_error" as PublicHttpErrorTypeForStatus<Status>
		case 404:
			return "not_found_error" as PublicHttpErrorTypeForStatus<Status>
		case 409:
			return "conflict_error" as PublicHttpErrorTypeForStatus<Status>
		case 429:
			return "rate_limit_error" as PublicHttpErrorTypeForStatus<Status>
		default:
			return "api_error" as PublicHttpErrorTypeForStatus<Status>
	}
}

/**
 * Materialize the safe public body owned by a tagged error. `HttpTaggedError`
 * installs it on the instance, so handlers can fail with the original tagged
 * error and let the endpoint schema serialize it directly.
 */
export const publicHttpErrorBody = <Error extends SelfDescribingHttpError>(
	error: Error,
): PublicHttpErrorBody<Error["_tag"], PublicHttpErrorStatusOf<Error>> => {
	const policy = publicHttpErrorPolicy(error)
	const retryAfterSeconds = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(policy.retryAfterSeconds), (retryAfterSeconds) =>
			resolve(retryAfterSeconds, error),
		),
	)
	const retryAt = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(policy.retryAt), (retryAt) => resolve(retryAt, error)),
	)
	const param = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(policy.param), (param) => resolve(param, error)),
	)
	const details = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(policy.publicDetails), (value) => publicDetails(value, error)),
	)

	return {
		_tag: error._tag,
		type: publicHttpErrorTypeForStatus(policy.status),
		code: resolve(policy.code, error),
		title: resolve(policy.title, error),
		message:
			policy.exposure === "public_message"
				? explainedMessage(error.message, policy.messageDetails?.(error) ?? [])
				: resolve(policy.message, error),
		retryable: policy.retry !== "never",
		recovery: policy.recovery,
		...(!(retryAfterSeconds === undefined) ? { retry_after_seconds: retryAfterSeconds } : undefined),
		...(!(retryAt === undefined) ? { retry_at: retryAt } : undefined),
		...(!(param === undefined) ? { param } : undefined),
		...(!(details === undefined) ? { details } : undefined),
	}
}

/** Each reason once, and none the message already states. */
const explainedMessage = (message: string, details: ReadonlyArray<string>): string => {
	const reasons = Arr.filter(Arr.dedupe(details), (detail) => !Str.includes(detail)(message))
	return Arr.isReadonlyArrayNonEmpty(reasons) ? `${message}: ${Arr.join(reasons, "; ")}` : message
}

const isDetailValue = (value: unknown): value is string | number | boolean =>
	Predicate.isString(value) || Predicate.isNumber(value) || Predicate.isBoolean(value)

/** Only scalar values pass, so an allowlisted field can never carry an object out. */
const publicDetails = <Error extends PublicTaggedError>(
	allowlist: { readonly [wireKey: string]: keyof Error & string },
	error: Error,
): PublicHttpErrorDetails | undefined => {
	const values = Record.filter(
		Record.map(allowlist, (field) => error[field]),
		isDetailValue,
	)
	return Record.isEmptyRecord(values) ? undefined : values
}

/**
 * Why a review pass stopped without a report, in the fixed vocabulary the pull request is shown.
 *
 * The raw cause stays in logs and spans; only the reason reaches GitHub, as the prefix of the error
 * the row stores (`time_limit: ...`), which `PrReviewService` turns back into one sentence.
 */
import {
	AgentPolicyError,
	ContextBudgetError,
	ContextOverflowError,
	ModelProtocolError,
} from "@yielded/agent/agent-error"
import { PR_REVIEW_FAILURE_COPY, type PrReviewFailureReason } from "@maple/domain/http"
import { Cause, Option, Schema, Array as Arr, Record as Rec, String as Str } from "effect"
import { isAiError, type AiError } from "effect/ai/AiError"

/** Whose OpenRouter key the run used: a rejected org key is theirs to fix, a rejected Maple key is ours. */
export interface ReviewFailureContext {
	readonly ownKey: boolean
}

/** What a provider failure means for the pull request. Only the reason's tag is read, never its text. */
const providerReason = (error: AiError, context: ReviewFailureContext): PrReviewFailureReason => {
	switch (error.reason._tag) {
		case "AuthenticationError":
			return context.ownKey ? "org_key_rejected" : "service_misconfigured"
		case "QuotaExhaustedError":
			return context.ownKey ? "org_key_no_credits" : "service_misconfigured"
		case "RateLimitError":
		case "InternalProviderError":
		case "NetworkError":
			return "provider_unavailable"
		default:
			return "model_error"
	}
}

/** How the engine words a stream that ended on the provider's `error` part. */
const MODEL_RESPONSE_FAILED = "Model response failed:"

/** Provider failures, which rank below any typed limit the same cause carries. */
const PROVIDER_REASONS: ReadonlySet<PrReviewFailureReason> = new Set([
	"model_error",
	"provider_unavailable",
	"service_misconfigured",
	"org_key_rejected",
	"org_key_no_credits",
])

/** The reason one error names, or `undefined` for one that says nothing specific. */
const reasonOf = (error: unknown, context: ReviewFailureContext): PrReviewFailureReason | undefined => {
	if (Schema.is(AgentPolicyError)(error)) {
		switch (error.limit) {
			case "duration":
				return "time_limit"
			case "repeated-failures":
				return "stuck"
			default:
				return "step_limit"
		}
	}
	if (Schema.is(ContextBudgetError)(error) || Schema.is(ContextOverflowError)(error)) return "context_limit"
	// The engine's run-event and response-part ceilings: the run outgrew its room, like a step limit.
	if (Schema.is(ModelProtocolError)(error) && /exceeded the \d+-(event|part)/.test(error.message))
		return "step_limit"
	// An error part inside a 200 stream (an upstream 500 mid-response): the provider's outage, not ours.
	if (Schema.is(ModelProtocolError)(error) && Str.startsWith(MODEL_RESPONSE_FAILED)(error.message))
		return "provider_unavailable"
	// Any other protocol break is one malformed response (a tool call cut short, a part that does not
	// encode): the model's, and the next response is usually whole.
	if (Schema.is(ModelProtocolError)(error)) return "model_error"
	if (isAiError(error)) return providerReason(error, context)
	return undefined
}

/**
 * The reason a failed run's cause names. Every failure is read, not only the first, so a typed
 * limit is reported even when a generic failure sits ahead of it; otherwise it is an `agent_error`.
 */
export const reviewFailureReason = (
	cause: Cause.Cause<unknown>,
	context: ReviewFailureContext,
): PrReviewFailureReason => {
	const errors = Arr.flatMap(cause.reasons, (reason) =>
		Cause.isFailReason(reason) ? [reason.error] : Cause.isDieReason(reason) ? [reason.defect] : [],
	)
	const reasons = Arr.flatMap(errors, (error) => Arr.fromNullishOr(reasonOf(error, context)))
	return Arr.findFirst(reasons, (reason) => !PROVIDER_REASONS.has(reason)).pipe(
		Option.orElse(() => Arr.head(reasons)),
		Option.getOrElse((): PrReviewFailureReason => "agent_error"),
	)
}

/**
 * The row's `error` for a reason: its code first, so it can be read back. No retry hint: this
 * worker does not know the install's App login, and the comment and check already carry one.
 */
export const reviewFailureError = (reason: PrReviewFailureReason): string =>
	`${reason}: ${PR_REVIEW_FAILURE_COPY[reason]}`

const ProviderErrorCode = Schema.Union([Schema.String, Schema.Number])

/** The router's error envelope; `raw` is the upstream provider's own JSON, a string. */
const RouterErrorBody = Schema.fromJsonString(
	Schema.Struct({
		error: Schema.Struct({
			code: Schema.optionalKey(ProviderErrorCode),
			metadata: Schema.optionalKey(
				Schema.Struct({
					provider_name: Schema.optionalKey(Schema.String),
					raw: Schema.optionalKey(Schema.String),
				}),
			),
		}),
	}),
)

/** OpenAI-style upstream error: only its codes, never `message`, which can quote the input. */
const UpstreamErrorBody = Schema.fromJsonString(
	Schema.Struct({
		error: Schema.Struct({
			type: Schema.optionalKey(Schema.String),
			code: Schema.optionalKey(Schema.NullOr(ProviderErrorCode)),
			param: Schema.optionalKey(Schema.NullOr(Schema.String)),
		}),
	}),
)

const decodeRouterBody = Schema.decodeUnknownOption(RouterErrorBody)
const decodeUpstreamBody = Schema.decodeUnknownOption(UpstreamErrorBody)

const field = (value: string | number | null | undefined): ReadonlyArray<string> =>
	value === undefined || value === null ? [] : [Str.slice(0, 200)(String(value))]

/**
 * Why a provider refused a request, for the log line only: provider name, codes, type and param.
 * The body itself is never logged, since a refusal can quote the customer's diff.
 */
export const providerErrorDetails = (cause: Cause.Cause<unknown>): Record<string, string> => {
	const bodies = Arr.flatMap(cause.reasons, (reason) =>
		Cause.isFailReason(reason) && isAiError(reason.error) && "http" in reason.error.reason
			? Arr.fromNullishOr(reason.error.reason.http?.body)
			: [],
	)
	const router = Option.flatMap(Arr.head(bodies), decodeRouterBody)
	if (Option.isNone(router)) return {}
	const { code, metadata } = router.value.error
	const upstream = Option.getOrUndefined(
		Option.flatMap(Option.fromNullishOr(metadata?.raw), decodeUpstreamBody),
	)?.error
	const entries: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
		["provider.name", field(metadata?.provider_name)],
		["provider.error.code", field(code)],
		["provider.upstream.type", field(upstream?.type)],
		["provider.upstream.code", field(upstream?.code)],
		["provider.upstream.param", field(upstream?.param)],
	]
	return Rec.fromEntries(
		Arr.flatMap(entries, ([key, value]) => Arr.map(value, (v): [string, string] => [key, v])),
	)
}

import {
	Number as Num,
	DateTime,
	Context,
	Clock,
	Effect,
	Option,
	Queue,
	Random,
	Stream,
	Array as Arr,
	String as Str,
} from "effect"
import {
	FAILURE_SENTENCE,
	failureMessage,
	isTransientOutage,
	isWarehouseFailure,
	type LoadFailure,
} from "../data/load-failure"
import {
	isExhausted,
	postponed,
	probed,
	RESUME_WINDOW_MS,
	resume,
	type RetryBudget,
} from "./auto-retry-budget"

const liveRandom = Context.get(Context.empty(), Random.Random)

// Framework-free state, ids and helpers the Effect UI kit reads.

// The error state: a failure's glyph, sentence and retry. The failure is already the
// `displayError` body (`data/load-failure.ts`).

/** What the reader can do about it: wait (`outage`), change the request (`fixable`), or get access. */
export type FailureKind = "outage" | "fixable" | "access"

/** Finer-grained semantic category derived from `type` and `recovery`. */
export type FailureCategory =
	| "access"
	| "payment"
	| "reconnect"
	| "not_found"
	| "conflict"
	| "fixable"
	| "rate_limit"
	| "support"
	| "refresh"
	| "outage"

export const failureCategory = (failure: LoadFailure): FailureCategory => {
	if (failure.type === "payment_error") return "payment"
	if (failure.recovery === "reconnect") return "reconnect"
	if (
		failure.type === "permission_error" ||
		failure.type === "authentication_error" ||
		failure.recovery === "request_access" ||
		failure.recovery === "reauthenticate"
	)
		return "access"
	if (failure.type === "not_found_error") return "not_found"
	if (failure.type === "conflict_error") return "conflict"
	if (failure.type === "rate_limit_error") return "rate_limit"
	if (failure.recovery === "contact_support") return "support"
	if (
		failure.recovery === "fix_request" ||
		(failure.type === "invalid_request_error" && !failure.retryable)
	)
		return "fixable"
	if (failure.recovery === "refresh") return "refresh"
	return "outage"
}

export const failureKind = (failure: LoadFailure): FailureKind => {
	switch (failureCategory(failure)) {
		case "access":
		case "payment":
		case "reconnect":
			return "access"
		case "fixable":
		case "not_found":
		case "conflict":
			return "fixable"
		case "rate_limit":
		case "support":
		case "refresh":
		case "outage":
			return "outage"
	}
}

/**
 * Whether an error without a retry action should append generic reload/retry fallback guidance.
 * Only transient outages and unexpected failures qualify; non-transient errors (permission, auth,
 * not found, payment, invalid request, conflict, rate limit, reconnect, contact support, none)
 * carry their own guidance and must not tell the user to reload.
 */
export const shouldAppendFallbackRecovery = (failure: LoadFailure): boolean => {
	if (
		failure.type === "permission_error" ||
		failure.type === "authentication_error" ||
		failure.type === "not_found_error" ||
		failure.type === "payment_error" ||
		failure.type === "invalid_request_error" ||
		failure.type === "conflict_error" ||
		failure.type === "rate_limit_error"
	)
		return false
	if (
		failure.recovery === "request_access" ||
		failure.recovery === "reauthenticate" ||
		failure.recovery === "fix_request" ||
		failure.recovery === "reconnect" ||
		failure.recovery === "contact_support" ||
		failure.recovery === "none"
	)
		return false
	return isTransientOutage(failure) || failure.code === "unexpected_error"
}

/** Human-readable wait duration for `retry_after_seconds` (pure, no wall-clock read). */
export const formatRetryAfterSeconds = (seconds: number): string => {
	const rounded = Num.ReducerMax.combine(1, Num.round(seconds, 0))
	if (rounded < 60) return rounded === 1 ? "1 second" : `${rounded} seconds`
	const minutes = Math.ceil(Num.divideUnsafe(rounded, 60))
	return minutes === 1 ? "1 minute" : `${minutes} minutes`
}

/** Wait timing hint derived from `retry_after_seconds` or `retry_at`. */
export const retryAfterHint = (failure: LoadFailure): string | undefined => {
	if (failure.retry_after_seconds !== undefined && failure.retry_after_seconds > 0) {
		return `Try again in ${formatRetryAfterSeconds(failure.retry_after_seconds)}.`
	}
	if (failure.retry_at !== undefined) {
		return `Try again after ${failure.retry_at}.`
	}
	return undefined
}

/** Earliest epoch ms at which an auto-retry probe may fire given `retry_after_seconds` / `retry_at`. */
export const retryNotBeforeMs = (
	nowMs: number,
	minDelayMs?: number,
	retryAt?: string,
): number | undefined => {
	const fromDelay = minDelayMs !== undefined && minDelayMs > 0 ? Num.sum(nowMs, minDelayMs) : undefined
	const fromAt = Option.getOrUndefined(
		Option.flatMap(Option.fromUndefinedOr(retryAt), (at) =>
			Option.map(DateTime.make(at), (dt) => dt.epochMilliseconds),
		),
	)
	if (fromDelay !== undefined && fromAt !== undefined) return Num.ReducerMax.combine(fromDelay, fromAt)
	return fromDelay ?? fromAt
}

export const FAILURE_KIND_TINT = {
	outage: "bg-severity-error-a2 text-severity-error",
	fixable: "bg-severity-warn-a2 text-severity-warn",
	access: "bg-muted text-muted-foreground",
} satisfies Record<FailureKind, string>

/** One backoff per page and retry Message, shared by every mount that retries the same thing. */
const budgets = new Map<string, RetryBudget>()

export interface NetworkAutoRetryOptions {
	readonly minDelayMs?: number | undefined
	readonly retryAt?: string | undefined
}

/** Jittered backoff probes, plus the `online` and visibility events; `probe` is each one's value. */
export const networkAutoRetryProbes = <A>(
	retryKey: string,
	probe: () => A,
	options?: NetworkAutoRetryOptions,
): Stream.Stream<A> =>
	Stream.callback<A>((queue) =>
		Effect.acquireRelease(
			Effect.flatMap(Effect.all([Clock.currentTimeMillis, Random.next]), ([now, jitter]) =>
				Effect.sync(() => {
					const key = `${location.pathname} ${retryKey}`
					budgets.forEach((budget, other) => {
						if (Num.subtract(now, budget.touchedAt) >= RESUME_WINDOW_MS) budgets.delete(other)
					})
					const notBefore = retryNotBeforeMs(now, options?.minDelayMs, options?.retryAt)
					const resumed = resume(budgets.get(key), now, jitter)
					const clamped =
						notBefore !== undefined && resumed.nextAt < notBefore
							? { ...resumed, nextAt: notBefore }
							: resumed
					budgets.set(key, clamped)
					const state = { timeout: 0 }
					const offer = () => Queue.offerUnsafe(queue, probe())
					const canProbeNow = () =>
						notBefore === undefined || DateTime.nowUnsafe().epochMilliseconds >= notBefore
					const offerIfAllowed = () => {
						if (canProbeNow()) offer()
					}
					const schedule = () => {
						const budget = budgets.get(key)
						if (budget === undefined || isExhausted(budget)) return
						state.timeout = window.setTimeout(
							() => {
								const due = budgets.get(key)
								const at = DateTime.nowUnsafe().epochMilliseconds
								if (due !== undefined && at >= due.nextAt) {
									const isUp = !document.hidden && navigator.onLine !== false
									budgets.set(
										key,
										isUp
											? // @effect-diagnostics-next-line globalRandom:off -- retry jitter in a DOM timer loop
												probed(due, at, liveRandom.nextDoubleUnsafe())
											: // @effect-diagnostics-next-line globalRandom:off -- retry jitter in a DOM timer loop
												postponed(due, at, liveRandom.nextDoubleUnsafe()),
									)
									if (isUp) offer()
								}
								schedule()
							},
							Num.ReducerMax.combine(
								0,
								Num.subtract(budget.nextAt, DateTime.nowUnsafe().epochMilliseconds),
							),
						)
					}
					const onVisibilityChange = () => {
						if (!document.hidden && navigator.onLine !== false) offerIfAllowed()
					}
					window.addEventListener("online", offerIfAllowed)
					document.addEventListener("visibilitychange", onVisibilityChange)
					schedule()
					return () => {
						window.removeEventListener("online", offerIfAllowed)
						document.removeEventListener("visibilitychange", onVisibilityChange)
						window.clearTimeout(state.timeout)
					}
				}),
			),
			(release) => Effect.sync(release),
		),
	)

/** A "retry soon" ending ("Retry in a few seconds.", "Try again or reload.") the retry affordance replaces. */
export const RETRY_SOON_ENDING =
	/\s*(?:Retry|Try again)(?: in a few seconds| in a moment| shortly| when you're ready| or reload)?(?:, or reload if the problem continues)?\.$/

export { FAILURE_SENTENCE } from "../data/load-failure"

/** A failure's one sentence: a failing warehouse, a dropped backend and an unknown error read as their class. */
export const failureSentence = (failure: LoadFailure): string => {
	if (failure.code === "unexpected_error") return FAILURE_SENTENCE.unknown
	if (isTransientOutage(failure))
		return isWarehouseFailure(failure) ? FAILURE_SENTENCE.warehouse : FAILURE_SENTENCE.backend
	return failureMessage(failure)
}

/** An auto-retrying failure's message: its own cause, an optional note, then "Retrying automatically…". */
export const autoRetryMessage = (message: string, note?: string): string =>
	Arr.join(
		[
			Str.replace(RETRY_SOON_ENDING, "")(message),
			...(note === undefined ? [] : [note]),
			"Retrying automatically…",
		],
		" ",
	)

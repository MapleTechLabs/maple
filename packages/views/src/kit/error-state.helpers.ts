import {
	Number as Num,
	DateTime,
	Context,
	Clock,
	Effect,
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

export type ErrorStateOptions<M> = Readonly<{
	failure: LoadFailure
	title?: string | undefined
	onRetry?: M | undefined
	/** Keep the auto-retry but draw no button: a page-level strip already offers Try again. */
	hidesRetryButton?: boolean | undefined
	/** Replaces the failure's own message, when it names another subject than this one. */
	message?: string | undefined
	/** `quiet`: one muted line (the title) under a page-level error that already explains it. */
	variant?: "panel" | "row" | "inline" | "quiet" | undefined
	/** Overrides the glyph `failureKind` derives from the failure. */
	kind?: FailureKind | undefined
	/** A sentence after the message, e.g. what the failure leaves untouched. */
	note?: string | undefined
	/** A way forward that does not need the load, drawn beside Try again. */
	secondaryAction?: Readonly<{ label: string; onClick: M }> | undefined
	className?: string | undefined
}>

/** What the reader can do about it: wait (`outage`), change the request (`fixable`), or get access. */
export type FailureKind = "outage" | "fixable" | "access"

export const failureKind = (failure: LoadFailure): FailureKind => {
	if (
		failure.type === "permission_error" ||
		failure.type === "authentication_error" ||
		failure.recovery === "request_access" ||
		failure.recovery === "reauthenticate"
	)
		return "access"
	if (
		failure.recovery === "fix_request" ||
		(failure.type === "invalid_request_error" && !failure.retryable)
	)
		return "fixable"
	return "outage"
}

export const FAILURE_KIND_TINT = {
	outage: "bg-severity-error-a2 text-severity-error",
	fixable: "bg-severity-warn-a2 text-severity-warn",
	access: "bg-muted text-muted-foreground",
} satisfies Record<FailureKind, string>

/** One backoff per page and retry Message, shared by every mount that retries the same thing. */
const budgets = new Map<string, RetryBudget>()

/** Jittered backoff probes, plus the `online` and visibility events; `probe` is each one's value. */
export const networkAutoRetryProbes = <A>(retryKey: string, probe: () => A): Stream.Stream<A> =>
	Stream.callback<A>((queue) =>
		Effect.acquireRelease(
			Effect.flatMap(Effect.all([Clock.currentTimeMillis, Random.next]), ([now, jitter]) =>
				Effect.sync(() => {
					const key = `${location.pathname} ${retryKey}`
					budgets.forEach((budget, other) => {
						if (Num.subtract(now, budget.touchedAt) >= RESUME_WINDOW_MS) budgets.delete(other)
					})
					budgets.set(key, resume(budgets.get(key), now, jitter))
					const state = { timeout: 0 }
					const offer = () => Queue.offerUnsafe(queue, probe())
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
						if (!document.hidden && navigator.onLine !== false) offer()
					}
					window.addEventListener("online", offer)
					document.addEventListener("visibilitychange", onVisibilityChange)
					schedule()
					return () => {
						window.removeEventListener("online", offer)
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

import { Number as Num, Clock, Context, Effect, Layer, Option } from "effect"
import { SelfHostedLoginRateLimitError } from "@maple/domain/http"
import { SelfHostedLoginRateLimit } from "@maple/backend/platform/bindings"
import { Env } from "@maple/backend/platform/Env"

/** Root-password attempts one client may make per window, right or wrong. */
export const SELF_HOSTED_LOGIN_RATE_LIMIT_ATTEMPTS = 10
/**
 * Aggregate failed credential attempts across all clients per window,
 * so rotating source IPs cannot brute-force credentials while normal
 * successful sign-ins do not consume the global failure budget.
 */
export const SELF_HOSTED_LOGIN_GLOBAL_RATE_LIMIT_ATTEMPTS = 30
export const SELF_HOSTED_LOGIN_RATE_LIMIT_PERIOD_SECONDS = 60
/** Past this many live clients, new ones share one bucket, so the map cannot grow without bound. */
const MAX_TRACKED_CLIENTS = 10_000
const OVERFLOW_KEY = "overflow"

export interface SelfHostedLoginRateLimitOptions {
	/** Logical namespace so separate endpoints (e.g. preview sign-in) keep separate budgets. */
	readonly bucket?: string | undefined
}

export interface SelfHostedLoginRateLimiterApi {
	/**
	 * Enforces the aggregate failure cap (without debiting it) and spends one per-client attempt
	 * for `clientKey`, failing before credential verification if either limit is exhausted.
	 */
	readonly check: (
		clientKey: string,
		options?: SelfHostedLoginRateLimitOptions,
	) => Effect.Effect<void, SelfHostedLoginRateLimitError>
	/**
	 * Records one failed credential check against the shared global failure bucket, failing once
	 * the bucket is exhausted so concurrent requests at the boundary also receive 429.
	 */
	readonly recordFailure: (
		options?: SelfHostedLoginRateLimitOptions,
	) => Effect.Effect<void, SelfHostedLoginRateLimitError>
}

const limited = (retryAfterSeconds: number) =>
	new SelfHostedLoginRateLimitError({
		message: "Too many sign-in attempts. Wait a minute and try again.",
		retryAfterSeconds,
	})

/**
 * Limits `POST /api/auth/login` per client. The api Worker uses its rate-limit binding; a host
 * without one (or a binding outage) falls back to a fixed window held in this process, so the
 * limit never fails open.
 */
export class SelfHostedLoginRateLimiter extends Context.Service<
	SelfHostedLoginRateLimiter,
	SelfHostedLoginRateLimiterApi
>()("@maple/backend/services/SelfHostedLoginRateLimiter", {
	make: Effect.gen(function* () {
		const env = yield* Env
		const binding = yield* Effect.serviceOption(SelfHostedLoginRateLimit)
		const periodMs = Num.multiply(SELF_HOSTED_LOGIN_RATE_LIMIT_PERIOD_SECONDS, 1000)
		const windows = new Map<string, { readonly startedAt: number; attempts: number }>()
		const globalWindows = new Map<string, { readonly startedAt: number; attempts: number }>()

		const prune = (now: number) =>
			windows.forEach((window, key) => {
				if (Num.subtract(now, window.startedAt) >= periodMs) windows.delete(key)
			})

		const assertGlobalNotExhaustedInProcess = Effect.fn(
			"SelfHostedLoginRateLimiter.assertGlobalNotExhaustedInProcess",
		)(function* (bucket: string) {
			const now = yield* Clock.currentTimeMillis
			const current = globalWindows.get(bucket)
			if (current === undefined || Num.subtract(now, current.startedAt) >= periodMs) return
			if (current.attempts >= SELF_HOSTED_LOGIN_GLOBAL_RATE_LIMIT_ATTEMPTS) {
				return yield* limited(
					Num.ReducerMax.combine(
						1,
						Math.ceil(
							Num.divideUnsafe(Num.subtract(Num.sum(current.startedAt, periodMs), now), 1000),
						),
					),
				)
			}
		})

		const checkGlobalInProcess = Effect.fn("SelfHostedLoginRateLimiter.checkGlobalInProcess")(function* (
			bucket: string,
		) {
			const now = yield* Clock.currentTimeMillis
			const current = globalWindows.get(bucket)
			if (current === undefined || Num.subtract(now, current.startedAt) >= periodMs) {
				globalWindows.set(bucket, { startedAt: now, attempts: 1 })
				return
			}
			if (current.attempts >= SELF_HOSTED_LOGIN_GLOBAL_RATE_LIMIT_ATTEMPTS) {
				return yield* limited(
					Num.ReducerMax.combine(
						1,
						Math.ceil(
							Num.divideUnsafe(Num.subtract(Num.sum(current.startedAt, periodMs), now), 1000),
						),
					),
				)
			}
			current.attempts = Num.increment(current.attempts)
		})

		const checkInProcess = Effect.fn("SelfHostedLoginRateLimiter.checkInProcess")(function* (
			bucket: string,
			clientKey: string,
		) {
			const now = yield* Clock.currentTimeMillis
			if (windows.size >= MAX_TRACKED_CLIENTS) prune(now)
			const namespacedKey = `${bucket}:${clientKey}`
			const key =
				windows.has(namespacedKey) || windows.size < MAX_TRACKED_CLIENTS
					? namespacedKey
					: `${bucket}:${OVERFLOW_KEY}`
			const current = windows.get(key)
			if (current === undefined || Num.subtract(now, current.startedAt) >= periodMs) {
				windows.set(key, { startedAt: now, attempts: 1 })
				return
			}
			if (current.attempts >= SELF_HOSTED_LOGIN_RATE_LIMIT_ATTEMPTS) {
				return yield* limited(
					Num.ReducerMax.combine(
						1,
						Math.ceil(
							Num.divideUnsafe(Num.subtract(Num.sum(current.startedAt, periodMs), now), 1000),
						),
					),
				)
			}
			current.attempts = Num.increment(current.attempts)
		})

		const check = Effect.fn("SelfHostedLoginRateLimiter.check")(function* (
			clientKey: string,
			options?: SelfHostedLoginRateLimitOptions,
		) {
			const bucket = options?.bucket ?? "self-hosted-login"
			yield* assertGlobalNotExhaustedInProcess(bucket)
			const namespacedKey = `${bucket}:${clientKey}`
			if (Option.isNone(binding)) {
				yield* checkInProcess(bucket, clientKey)
			} else {
				const outcome = yield* binding.value
					.limit(`${env.MAPLE_ENVIRONMENT}:${namespacedKey}`)
					.pipe(Effect.option)
				if (Option.isNone(outcome)) {
					yield* Effect.logWarning("Login rate limiter unavailable; using the in-process limit")
					yield* checkInProcess(bucket, clientKey)
				} else if (!outcome.value.success) {
					return yield* limited(SELF_HOSTED_LOGIN_RATE_LIMIT_PERIOD_SECONDS)
				}
			}
		})

		const recordFailure = Effect.fn("SelfHostedLoginRateLimiter.recordFailure")(function* (
			options?: SelfHostedLoginRateLimitOptions,
		) {
			const bucket = options?.bucket ?? "self-hosted-login"
			yield* checkGlobalInProcess(bucket)
		})

		return { check, recordFailure } satisfies SelfHostedLoginRateLimiterApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}

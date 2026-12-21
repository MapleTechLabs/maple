import { Html } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { UiSchema } from "effect/ui"
import { Effect, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import type { LoadFailure } from "../data/load-failure"
import { ErrorState, failureCategory, failureKind, NetworkAutoRetry } from "./ErrorState"
import { retryAfterHint, retryNotBeforeMs, shouldAppendFallbackRecovery } from "./error-state.helpers"

const HostMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
})

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const makeHost = (failure: LoadFailure, withRetry: boolean) =>
	Html.component({
		name: "ErrorStateTestHost",
		model: Schema.Struct({ retries: Schema.Number }),
		message: HostMessage,
	}).make({
		init: () => ({ retries: 0 }),
		update: {
			ClickedRetry: ($) => $.evolve({ retries: $.model.retries + 1 }),
		},
		view: (h, model) =>
			h.div.children(
				h.span.attr("data-retries", String(model.retries)),
				ErrorState(h, {
					failure,
					onRetry: withRetry ? HostMessage.ClickedRetry() : undefined,
				}),
			),
	})

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const baseFailure = (overrides: Partial<LoadFailure>): LoadFailure => ({
	_tag: "@maple/http/errors/TestError",
	type: "api_error",
	code: "test_error",
	title: "Something failed",
	message: "The operation could not complete.",
	retryable: false,
	recovery: "none",
	...overrides,
})

describe("error-state helpers", () => {
	it("distinguishes failure categories and kinds accurately", () => {
		expect
			.soft(failureCategory(baseFailure({ type: "not_found_error", recovery: "none" })))
			.toBe("not_found")
		expect.soft(failureKind(baseFailure({ type: "not_found_error", recovery: "none" }))).toBe("fixable")

		expect
			.soft(failureCategory(baseFailure({ type: "conflict_error", recovery: "refresh" })))
			.toBe("conflict")
		expect.soft(failureKind(baseFailure({ type: "conflict_error", recovery: "refresh" }))).toBe("fixable")

		expect
			.soft(failureCategory(baseFailure({ type: "payment_error", recovery: "contact_support" })))
			.toBe("payment")
		expect
			.soft(failureKind(baseFailure({ type: "payment_error", recovery: "contact_support" })))
			.toBe("access")

		expect
			.soft(failureCategory(baseFailure({ type: "api_error", recovery: "reconnect" })))
			.toBe("reconnect")
		expect.soft(failureKind(baseFailure({ type: "api_error", recovery: "reconnect" }))).toBe("access")

		expect
			.soft(
				failureCategory(
					baseFailure({ type: "rate_limit_error", retryable: true, recovery: "retry" }),
				),
			)
			.toBe("rate_limit")
		expect
			.soft(failureKind(baseFailure({ type: "rate_limit_error", retryable: true, recovery: "retry" })))
			.toBe("outage")

		expect
			.soft(failureCategory(baseFailure({ type: "api_error", recovery: "contact_support" })))
			.toBe("support")
	})

	it("only appends reload/retry fallback guidance for transient outages and unexpected errors", () => {
		const nonFallbackCases: ReadonlyArray<LoadFailure> = [
			baseFailure({ type: "permission_error", recovery: "request_access" }),
			baseFailure({ type: "authentication_error", recovery: "reauthenticate" }),
			baseFailure({ type: "not_found_error", recovery: "none" }),
			baseFailure({ type: "payment_error", recovery: "contact_support" }),
			baseFailure({ type: "invalid_request_error", recovery: "fix_request" }),
			baseFailure({ type: "conflict_error", recovery: "refresh" }),
			baseFailure({ type: "api_error", recovery: "reconnect" }),
			baseFailure({ type: "api_error", recovery: "contact_support" }),
			baseFailure({ type: "api_error", recovery: "none" }),
		]
		for (const failure of nonFallbackCases) {
			expect
				.soft(shouldAppendFallbackRecovery(failure), `${failure.type}/${failure.recovery}`)
				.toBe(false)
		}

		expect
			.soft(
				shouldAppendFallbackRecovery(
					baseFailure({ type: "api_error", retryable: true, recovery: "retry" }),
				),
			)
			.toBe(true)
		expect
			.soft(
				shouldAppendFallbackRecovery(
					baseFailure({ type: "api_error", code: "unexpected_error", recovery: "refresh" }),
				),
			)
			.toBe(true)
	})

	it("computes retry-after hints and earliest probe timestamps", () => {
		const rateLimited = baseFailure({
			type: "rate_limit_error",
			retryable: true,
			recovery: "retry",
			retry_after_seconds: 45,
		})
		expect.soft(retryAfterHint(rateLimited)).toBe("Try again in 45 seconds.")
		expect.soft(retryNotBeforeMs(1_000, 45_000, undefined)).toBe(46_000)

		const retryAt = "2026-12-21T12:05:00.000Z"
		const expectedAtMs = Date.UTC(2026, 11, 21, 12, 5, 0)
		expect.soft(retryNotBeforeMs(expectedAtMs - 10_000, undefined, retryAt)).toBe(expectedAtMs)
		expect.soft(retryNotBeforeMs(expectedAtMs - 10_000, 30_000, retryAt)).toBe(expectedAtMs + 20_000)
	})
})

describe("ErrorState rendering", () => {
	it("does not append reload guidance for permission, not-found, or invalid-request errors", async () => {
		for (const failure of [
			baseFailure({
				type: "permission_error",
				recovery: "request_access",
				message: "Ask an admin for access.",
			}),
			baseFailure({
				type: "not_found_error",
				recovery: "none",
				message: "That dashboard was deleted.",
			}),
			baseFailure({
				type: "invalid_request_error",
				recovery: "fix_request",
				message: "Check your filter syntax.",
			}),
		]) {
			await expect(
				run(
					Effect.gen(function* () {
						const s = yield* HtmlScene.make(makeHost(failure, false), {})
						s.expect(Locator.text("Reload the page or try again in a moment.")).toBeAbsent()
						s.expect(Locator.text(failure.message)).toExist()
					}),
				),
			).resolves.toBeUndefined()
		}
	})

	it("appends reload guidance when a transient outage has no retry handler", async () => {
		const outage = baseFailure({
			type: "api_error",
			code: "service_unavailable",
			retryable: true,
			recovery: "retry",
		})
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(makeHost(outage, false), {})
					s.expect(Locator.text("Reload the page or try again in a moment.")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("offers a Reload page action for StaleChunkError with or without onRetry", async () => {
		const staleChunk = baseFailure({
			_tag: "@maple/web/errors/StaleChunkError",
			code: "stale_chunk",
			title: "Maple was updated",
			message: "Reload to use the latest version.",
			retryable: false,
			recovery: "refresh",
		})
		await expect(
			run(
				Effect.gen(function* () {
					const withoutRetry = yield* HtmlScene.make(makeHost(staleChunk, false), {})
					withoutRetry.expect(HtmlLocator.role("link", { name: "Reload page" })).toExist()

					const withRetry = yield* HtmlScene.make(makeHost(staleChunk, true), {})
					withRetry.expect(HtmlLocator.role("button", { name: "Reload page" })).toExist()
					withRetry.click(HtmlLocator.role("button", { name: "Reload page" }))
					withRetry.expect(Locator.attr("data-retries", "1")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("surfaces retry_after_seconds and delays NetworkAutoRetry on 429 rate_limit_error", async () => {
		const rateLimit = baseFailure({
			type: "rate_limit_error",
			code: "rate_limited",
			title: "Too many requests",
			message: "Rate limit exceeded.",
			retryable: true,
			recovery: "retry",
			retry_after_seconds: 30,
		})
		await expect(
			run(
				Effect.gen(function* () {
					const withRetry = yield* HtmlScene.make(makeHost(rateLimit, true), {})
					withRetry
						.expect(Locator.text("Retrying automatically in 30 seconds…"))
						.toExist()
						.expectMount(
							NetworkAutoRetry({
								retryKey: encodeJson(HostMessage.ClickedRetry()),
								minDelayMs: 30_000,
							}),
						)

					const withoutRetry = yield* HtmlScene.make(makeHost(rateLimit, false), {})
					withoutRetry.expect(Locator.text("Try again in 30 seconds.")).toExist()
					withoutRetry.expect(Locator.text("Reload the page")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})
})

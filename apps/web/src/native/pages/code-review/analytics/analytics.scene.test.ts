// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Foldkit Analytics tab's scene and update tests, on the native page.
import type { CodeReviewAnalytics } from "@maple/domain/http"
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { NetworkAutoRetry } from "@maple/views/kit/ErrorState"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Effect, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate, ShowToast } from "../../../app-requests"
import { ANALYTICS, GITHUB, NO_ANALYTICS, NOW, ORG, PAYMENTS, WINDOW } from "../fixture-data"
import { AnalyticsPageNoDeps } from "./AnalyticsPage"
import {
	AnalyticsMessage as Msg,
	type AnalyticsModel,
	CompleteAnalyticsReloadSpin,
	ENTRY_MODEL,
	RefreshCodeReview,
	type Search,
} from "./def"
import { analyticsFixtureProps } from "./fixtures"
import { failure } from "./states"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const text = (value: string | RegExp) =>
	typeof value === "string" ? Locator.text(value, { exact: false }) : Locator.text(value)
const button = (name: string | RegExp) => HtmlLocator.role("button", { name })

type Given = Readonly<{
	search?: Search
	/** `null` keeps the read pending. */
	analytics?: CodeReviewAnalytics | LoadFailure | null
	model?: Partial<AnalyticsModel>
}>

const isFailure = (value: CodeReviewAnalytics | LoadFailure): value is LoadFailure => "recovery" in value

const given = (options: Given = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(
			AnalyticsPageNoDeps,
			analyticsFixtureProps(ORG, { search: options.search }),
		)
		s.given({ ...ENTRY_MODEL, ...options.model }, {})
		s.loaded("window", { window: WINDOW, nowMs: NOW })
		s.loaded("github", GITHUB)
		const analytics = options.analytics === undefined ? ANALYTICS : options.analytics
		if (analytics === null) {
			s.keepPending("analytics")
			s.keepPending("authors")
		} else if (isFailure(analytics)) {
			s.loadFailed("analytics", analytics)
			s.loadFailed("authors", analytics)
		} else {
			s.loaded("analytics", analytics)
			s.loaded("authors", analytics)
		}
		s.loaded("chartRuntime", {})
		// The charts' theme stays unread, so no chart mounts in a scene; the parity states draw them.
		s.keepPending("themeColors")
		return s
	})

/** The same page headless, for what a message does. */
const story = (options: Given = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(
			AnalyticsPageNoDeps,
			analyticsFixtureProps(ORG, { search: options.search }),
		)
		s.given({ ...ENTRY_MODEL, ...options.model }, {})
		s.loaded("window", { window: WINDOW, nowMs: NOW })
		s.loaded("github", GITHUB)
		s.loaded("analytics", ANALYTICS)
		s.loaded("authors", ANALYTICS)
		s.loaded("chartRuntime", {})
		s.keepPending("themeColors")
		return s
	})

/** The URL the page's one Navigate asked for. */
const navigatedTo = (s: {
	readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }>
}) => {
	const args = s.pending[0]?.command.args
	return typeof args === "object" && args !== null && "url" in args ? args.url : undefined
}

describe("code review analytics", () => {
	it("picking an author or a repository moves the URL; All clears it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ search: { repo: PAYMENTS } })
					s.send(Msg.PickedAuthor({ value: "ada-l" })).expectExact(Navigate)
					assert.strictEqual(navigatedTo(s), `/code-review?repo=${PAYMENTS}&author=ada-l`)
					s.resolve(Navigate, Component.noop)
					s.send(Msg.PickedRepository({ value: "all" })).expectExact(Navigate)
					assert.strictEqual(navigatedTo(s), "/code-review")
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("a filtered window with nothing in it offers to clear the filters", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ search: { author: "grace-h" }, analytics: NO_ANALYTICS })
					s.expect(text("No reviews match these filters")).toExist()
					s.click(button("Clear filters")).expectExact(Navigate)
					assert.strictEqual(navigatedTo(s), "/code-review")
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("an unfiltered empty window points at Settings, with nothing to clear", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ analytics: NO_ANALYTICS })
					s.expect(text("Turn on reviews for a repository in Settings")).toExist()
					s.expect(button("Clear filters")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("a failed read offers Try again, which refetches, and hides Reload", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ analytics: failure })
					s.expect(text("Couldn't load review analytics")).toExist()
					s.expect(button("Reload")).toBeAbsent()
					s.expectMount(NetworkAutoRetry)
					s.click(button("Try again")).expectExact(RefreshCodeReview)
					s.resolve(RefreshCodeReview, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("Reload reads the window up to now and spins until its own timer ends", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					s.send(Msg.ClickedReload()).expectExact(CompleteAnalyticsReloadSpin)
					assert.deepStrictEqual([s.model.refreshVersion, s.model.isReloading], [1, true])
					// The window reads again up to now (its args carry the Reload's count).
					s.loaded("window", { window: WINDOW, nowMs: NOW + 60_000 })
					// A spin from an earlier Reload ending leaves this one spinning.
					s.resolve(CompleteAnalyticsReloadSpin, Msg.CompletedReloadSpin({ version: 0 }))
					assert.strictEqual(s.model.isReloading, true)
					s.send(Msg.CompletedReloadSpin({ version: 1 }))
					assert.strictEqual(s.model.isReloading, false)
				}),
			),
		).resolves.toBeUndefined())

	it("a range wider than a year is refused with a toast", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					s.send(Msg.RejectedTimeRange({ maxRangeSeconds: 365 * 24 * 60 * 60 })).expectExact(
						ShowToast,
					)
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined())
})

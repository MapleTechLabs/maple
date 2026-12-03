// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Foldkit review sheet's behaviour (from the Pull requests and Issues scene tests), on the native sheet.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Dialog, DialogEvents } from "@maple/views/kit/Dialog"
import { NetworkAutoRetry } from "@maple/views/kit/ErrorState"
import { CodeReviewDetail } from "@maple/domain/http"
import { Array as Arr, Effect, Option, type Scope, Schema } from "effect"
import { assert, describe, expect, it } from "vitest"
import { failure } from "../analytics/states"
import { NOW, PAYMENTS } from "../fixture-data"
import {
	RefreshReviewCiRuns,
	RefreshReviewDetail,
	ReviewSheetEvents as Events,
	ReviewSheetMessage as Msg,
} from "./def"
import { DETAIL, EARLIER, REVIEW, reviewItem, RUNS } from "./fixture-data"
import { SHEET_ID, sheetFixtureProps } from "./fixtures"
import { ReviewSheet } from "./ReviewSheet"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const text = (value: string) => Locator.text(value, { exact: false })
const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
const link = (name: string | RegExp) => HtmlLocator.role("link", { name })

/** The sheet open on the fixture review, its review and runs read. */
const opened = (timePreset?: string) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(ReviewSheet, sheetFixtureProps({ timePreset }))
		s.given({}, {})
		s.loaded("detail", DETAIL)
		s.loaded("clock", NOW)
		s.loaded("ciRuns", RUNS)
		return s
	})

const argsOf = (s: { queryInfo: ReadonlyArray<{ name: string; args: unknown }> }, name: string) =>
	Arr.findFirst(s.queryInfo, (info) => info.name === name).pipe(
		Option.map((found) => found.args),
		Option.getOrUndefined,
	)

describe("code review sheet", () => {
	it("reads the open review, then its pull request's runs over 90 days to the minute after the clock", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(ReviewSheet, sheetFixtureProps({}))
					s.given({}, {})
					assert.deepStrictEqual(argsOf(s, "detail"), { orgId: "org_acme", reviewId: REVIEW })
					// Nothing else reads before the review is in.
					assert.strictEqual(argsOf(s, "clock"), undefined)
					assert.strictEqual(argsOf(s, "ciRuns"), undefined)
					s.expect(text("Loading review")).toExist()
					s.loaded("detail", DETAIL)
					s.loaded("clock", NOW + 1)
					s.keepPending("ciRuns")
					const end = NOW + 60_000
					assert.deepStrictEqual(argsOf(s, "ciRuns"), {
						orgId: "org_acme",
						query: {
							startTime: end - 90 * 24 * 60 * 60 * 1000,
							endTime: end,
							repositoryId: PAYMENTS,
							pullRequest: 7,
							limit: 20,
						},
					})
				}),
			),
		).resolves.toBeUndefined())

	it("closing the sheet asks the tab to drop `review`", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* opened()
					s.childEmit(Dialog, SHEET_ID, DialogEvents.RequestedClose())
					s.emitted(Events.Dismissed())
				}),
			),
		).resolves.toBeUndefined())

	it("moving to another review shows its skeleton, never the previous review", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* opened()
					s.expect(text(reviewItem.title)).toExist()
					s.props((props) => ({ ...props, reviewId: EARLIER }))
					s.keepPending("detail")
					s.expect(text(reviewItem.title)).toBeAbsent()
					s.expect(text("Loading review")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("the review's repository and author link to their pull requests in the tab's window", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* opened("6mo")
					s.expect(link("acme-shop/payments")).toHaveAttribute(
						"href",
						`/code-review/pull-requests?repo=${PAYMENTS}&timePreset=6mo`,
					)
					s.expect(link(/octocat/)).toHaveAttribute(
						"href",
						"/code-review/pull-requests?author=octocat&timePreset=6mo",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("a history entry opens that review; the current one is not a target", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* opened()
					const entries = s.all(HtmlLocator.role("button", { name: /issue/ }))
					assert.strictEqual(entries.length, 2)
					s.expect(button(/aaaaaaa/)).toHaveAttribute("disabled")
					s.click(button(/bbbbbbb/))
					s.emitted(Events.SelectedReview({ reviewId: EARLIER }))
				}),
			),
		).resolves.toBeUndefined())

	it("a failed review offers Try again, which reads it again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(ReviewSheet, sheetFixtureProps({}))
					s.given({}, {})
					s.loadFailed("detail", failure)
					s.expect(text("Couldn't load the review")).toExist()
					s.expectMount(NetworkAutoRetry({ retryKey: JSON.stringify(Msg.ClickedRetry()) }))
					s.click(button("Try again")).expectExact(RefreshReviewDetail)
					s.resolve(RefreshReviewDetail, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("failed runs keep the review and offer their own Try again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(ReviewSheet, sheetFixtureProps({}))
					s.given({}, {})
					s.loaded("detail", DETAIL)
					s.loaded("clock", NOW)
					s.loadFailed("ciRuns", failure)
					s.expect(text("Couldn't load CI runs")).toExist()
					s.expectMount(NetworkAutoRetry({ retryKey: JSON.stringify(Msg.ClickedRetryCiRuns()) }))
					s.expect(text(reviewItem.title)).toExist()
					s.click(button("Try again")).expectExact(RefreshReviewCiRuns)
					s.resolve(RefreshReviewCiRuns, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("an untitled pull request still has a title", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(ReviewSheet, sheetFixtureProps({}))
					s.given({}, {})
					s.loaded(
						"detail",
						Schema.decodeSync(CodeReviewDetail)({
							...Schema.encodeSync(CodeReviewDetail)(DETAIL),
							review: { ...reviewItem, title: null },
						}),
					)
					s.keepPending("clock")
					s.expect(text("Untitled pull request")).toExist()
				}),
			),
		).resolves.toBeUndefined())
})

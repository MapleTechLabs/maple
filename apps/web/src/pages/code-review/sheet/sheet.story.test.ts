// The review sheet follows a review that is still running, and keeps it on screen when a read fails.
import { Component } from "effect/ui"
import { HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, type Scope, String as Str } from "effect"
import { expect, it } from "vitest"
import { NOW } from "../fixture-data"
import { RefreshReviewDetail, ReviewSheetMessage } from "./def"
import { DETAIL, REVIEW } from "./fixture-data"
import { ReviewSheet } from "./ReviewSheet"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const PROPS = { id: "review", orgId: "org_acme", reviewId: REVIEW, timeZone: "UTC", window: {} }
const running = { ...DETAIL, review: { ...DETAIL.review, status: "running" as const } }

it("says a refresh failed over the review it keeps", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(ReviewSheet, PROPS)
				const notice = Locator.text("Couldn't refresh the review")
				s.loaded("detail", running).loaded("clock", NOW).keepPending("ciRuns")
				s.expect(notice).toBeAbsent()
				s.loadFailed("detail", toLoadFailure(new Error("down")))
				s.expect(notice).toExist()
				s.expect(Locator.text(running.review.title ?? "")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

it("reads a running review again until it finishes", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(ReviewSheet, PROPS)
				const isPolling = () => Arr.some(s.subscriptions, Str.startsWith("review-sheet-poll:true"))
				s.loaded("detail", running).loaded("clock", NOW).keepPending("ciRuns")
				expect(isPolling()).toBe(true)
				s.send(ReviewSheetMessage.TickedPoll())
				s.resolve(RefreshReviewDetail, Component.noop)
				s.loadFailed("detail", toLoadFailure(new Error("down")))
				expect(isPolling()).toBe(true)
				s.loaded("detail", DETAIL)
				expect(isPolling()).toBe(false)
			}),
		),
	).resolves.toBeUndefined()
})

// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Settings tab's review opportunity, weekly pull request counts and product events.
import * as Policy from "@maple/domain/policy"
import { Component } from "effect/ui"
import { Effect } from "effect"
import { assert, describe, expect, it } from "vitest"
import { failure } from "../analytics/states"
import { GITHUB_ACTIVE, GITHUB_NOT_CONNECTED } from "../fixture-data"
import { TrackCodeReview } from "../kit/Opportunity"
import { RefreshGithubStatus, ReviewOpportunityRepos } from "./commands"
import { SettingsMessage as Msg } from "./def"
import { argsOf, given, role, run, story, text } from "./scene"
import { STATUS } from "./states"

const TITLE = "2 repositories opened 40 pull requests this week without a review"
const TRACK = "codeReview/Track"
const REVIEW = role("button", { name: "Review 2 repositories" })
const [, PAYMENTS, DOCS] = GITHUB_ACTIVE.repositories

describe("code review settings, product events", () => {
	it("the status read reports the visit once, with what the list shows", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ keepTracks: true })
					expect(argsOf(s, TRACK)).toEqual([
						{
							event: "code_review_settings_viewed",
							props: { connected: true, repos_shown: 3, repos_enabled: 2, repos_with_prs: 0 },
						},
					])
					s.resolve(TrackCodeReview, Component.noop)
					s.send(Msg.ArrivedStatus({ status: STATUS }))
					expect(argsOf(s, TRACK)).toEqual([])
				}),
			),
		).resolves.toBeUndefined())

	it("not connected reports why nothing shows", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ status: GITHUB_NOT_CONNECTED, keepTracks: true })
					expect(argsOf(s, TRACK)).toEqual([
						{
							event: "code_review_settings_viewed",
							props: {
								connected: false,
								repos_shown: 0,
								repos_enabled: 0,
								repos_with_prs: 0,
								empty_reason: "not_connected",
							},
						},
					])
					s.resolve(TrackCodeReview, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("the opportunity is reported shown next to the visit", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ status: GITHUB_ACTIVE, keepTracks: true })
					expect(argsOf(s, TRACK)).toEqual([
						expect.objectContaining({ event: "code_review_settings_viewed" }),
						{
							event: "code_review_opportunity_shown",
							props: { surface: "settings", repos: 2, pull_requests: 40 },
						},
					])
					s.resolve(TrackCodeReview, Component.noop).resolve(TrackCodeReview, Component.noop)
				}),
			),
		).resolves.toBeUndefined())
})

describe("code review settings, the review opportunity", () => {
	it("shows no card while no unreviewed repository opened pull requests", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.expect(text("without a review")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("Review them switches review on for exactly those repositories, then reads the status again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: GITHUB_ACTIVE })
					s.expect(text(TITLE)).toExist()
					s.click(REVIEW).expectExact(ReviewOpportunityRepos)
					expect(argsOf(s, "codeReview/ReviewOpportunity")).toEqual([
						{ repositoryIds: [PAYMENTS!.id, DOCS!.id] },
					])
					s.expect(REVIEW).toHaveAttribute("aria-busy", "true")
					s.resolve(ReviewOpportunityRepos, Msg.SettledReviewOpportunity({ failure: null }))
					s.expectExact(RefreshGithubStatus).resolve(RefreshGithubStatus, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("the re-read after the save settles the card", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ status: GITHUB_ACTIVE })
					s.send(Msg.ClickedReviewOpportunity()).expectExact(ReviewOpportunityRepos)
					// One write while it is in flight.
					s.keepPending(ReviewOpportunityRepos).send(Msg.ClickedReviewOpportunity())
					expect(argsOf(s, "codeReview/ReviewOpportunity")).toHaveLength(1)
					s.resolve(ReviewOpportunityRepos, Msg.SettledReviewOpportunity({ failure: null }))
					assert.strictEqual(s.model.opportunity.phase, "saved")
					s.resolve(RefreshGithubStatus, Component.noop)
					s.send(Msg.ArrivedStatus({ status: STATUS }))
					assert.strictEqual(s.model.opportunity.phase, "idle")
				}),
			),
		).resolves.toBeUndefined())

	it("a failed save says so on the card and lets the button try again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: GITHUB_ACTIVE })
					s.click(REVIEW).resolve(ReviewOpportunityRepos, Msg.SettledReviewOpportunity({ failure }))
					s.expect(text(failure.message)).toExist()
					s.expect(REVIEW).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined())

	it("without a card on file the card says reviews start once one is added", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: GITHUB_ACTIVE, aiCardGate: "trial" })
					s.expect(text("Reviews start once a card is on file.")).toExist()
					s.expect(REVIEW).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined())

	it("a member sees the card with the button locked", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: GITHUB_ACTIVE, grants: Policy.grantsOf(["org:member"]) })
					s.expect(text(TITLE)).toExist()
					s.expect(REVIEW).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined())

	it("each row shows its week's pull requests, and a quiet one says nothing", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: GITHUB_ACTIVE })
					s.expect(text("34 PRs this week")).toExist()
					s.expect(text("6 PRs this week")).toExist()
					s.expect(text("0 PRs this week")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())
})

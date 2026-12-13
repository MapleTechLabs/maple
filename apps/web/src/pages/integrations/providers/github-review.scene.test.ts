// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The connect flow's review picker: busiest repositories ticked, one save, a member locked out.
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { VcsRepositoryId } from "@maple/domain/http"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { RetryStatuses } from "../hub-messages"
import { MEMBER } from "../detail/piece-states"
import { GithubCardMessage as Msg } from "./github"
import { argsOf, given, run, statusOf, story } from "./github-scene"
import { reviewPicksOf, SetGithubPrReviewMany, TrackReviewReposToggled } from "./github-model"
import { GITHUB_STATUSES, REPO_API, REPO_SHOP } from "./github-states"
import type { GithubCase } from "./github-states"

const role = HtmlLocator.role
const CHOOSE: GithubCase = { status: "reviewable", choose: true }
const API = Schema.decodeSync(VcsRepositoryId)(REPO_API)

describe("GitHub connect flow review picker", () => {
	it("ticks the repositories that opened pull requests, busiest first, and saves them in one call", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(CHOOSE)
					s.expect(role("checkbox", { name: /acme-shop\/shop/ })).toHaveAttribute(
						"aria-checked",
						"true",
					)
					s.expect(role("checkbox", { name: /acme-shop\/api/ })).toHaveAttribute(
						"aria-checked",
						"true",
					)
					s.expect(role("checkbox", { name: /acme-shop\/web/ })).toHaveAttribute(
						"aria-checked",
						"false",
					)
					s.expect(Locator.text("12 pull requests this week")).toExist()
					s.expect(Locator.text("No pull requests this week")).toExist()
					// Already reviewed: not offered again.
					s.expect(Locator.text("acme-shop/docs")).toBeAbsent()
					s.click(role("button", { name: "Review 2 repositories" })).expectExact(
						SetGithubPrReviewMany,
					)
					expect(argsOf(s)).toEqual([{ repositoryIds: [REPO_SHOP, REPO_API] }])
					s.fail(SetGithubPrReviewMany, toLoadFailure("x"))
					s.resolve(ShowToast, Component.noop)
					s.resolve(RetryStatuses, Component.noop)
					s.resolve(TrackReviewReposToggled, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a picked repository joins the save; an unticked one leaves it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(CHOOSE)
					const status = statusOf(CHOOSE)
					s.send(Msg.ToggledReviewRepo({ repoId: API }))
					expect(reviewPicksOf(s.model, status)).toEqual([REPO_SHOP])
					const web = GITHUB_STATUSES.reviewable.repositories[2]?.id
					expect(web).toBeDefined()
					if (web === undefined) return
					s.send(Msg.ToggledReviewRepo({ repoId: web }))
					expect(reviewPicksOf(s.model, status)).toEqual([REPO_SHOP, web])
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a save writes once, then reports what changed", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(CHOOSE)
					s.send(Msg.ClickedReviewRepos()).expectExact(SetGithubPrReviewMany)
					s.keepPending(SetGithubPrReviewMany)
					s.send(Msg.ClickedReviewRepos())
					expect(s.pending).toHaveLength(1)
					// The answer waits for the status re-read the save invalidates.
					s.resolve(SetGithubPrReviewMany, 2)
					expect(s.model.isSavingReview).toBe(true)
					s.loaded("status", GITHUB_STATUSES.reviewable)
					expect(s.model.isSavingReview).toBe(false)
					expect(argsOf(s)).toContainEqual({ count: 2, outcome: "saved" })
					s.resolve(ShowToast, Component.noop)
					s.resolve(TrackReviewReposToggled, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed save says so, re-reads the status and counts the failure", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(CHOOSE)
					s.send(Msg.ClickedReviewRepos()).expectExact(SetGithubPrReviewMany)
					s.fail(SetGithubPrReviewMany, toLoadFailure("x"))
					expect(s.model.isSavingReview).toBe(false)
					expect(argsOf(s)).toContainEqual({ count: 2, outcome: "failed" })
					s.resolve(ShowToast, Component.noop)
					s.resolve(RetryStatuses, Component.noop)
					s.resolve(TrackReviewReposToggled, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed save keeps the repositories the member ticked", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(CHOOSE)
					s.send(Msg.ToggledReviewRepo({ repoId: API }))
					s.send(Msg.ClickedReviewRepos()).expectExact(SetGithubPrReviewMany)
					s.fail(SetGithubPrReviewMany, toLoadFailure("x"))
					expect(reviewPicksOf(s.model, statusOf(CHOOSE))).toEqual([REPO_SHOP])
					s.resolve(ShowToast, Component.noop)
					s.resolve(RetryStatuses, Component.noop)
					s.resolve(TrackReviewReposToggled, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member without code review rights sees the picker locked", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ...CHOOSE, grants: MEMBER })
					s.expect(role("button", { name: "Review 2 repositories" })).toHaveAttribute("disabled")
					const locked = yield* story({ ...CHOOSE, grants: MEMBER })
					locked.send(Msg.ClickedReviewRepos())
					expect(locked.pending).toHaveLength(0)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("with no repository to offer, the row links to the settings instead", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: "empty", choose: true })
					s.expect(role("button", { name: /Review/ })).toBeAbsent()
					s.expect(role("link", { name: "Choose repositories" })).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})

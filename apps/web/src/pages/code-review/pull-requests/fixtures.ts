// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Pull requests tab on fixture data, for its tests and lab entries: no API, no writes. */
import { Component } from "effect/ui"
import { Number as Num, Effect, Layer } from "effect"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import {
	GetCodeReviewAnalytics,
	ListCodeReviewReviews,
	ResolveCodeReviewWindow,
} from "../../../queries/code-review"
import { GithubStatus } from "../../../queries/integrations"
import type { Answer } from "../analytics/states"
import { ANALYTICS, GITHUB, NOW, WINDOW } from "../fixture-data"
import { RefreshReviewCiRuns, RefreshReviewDetail } from "../sheet/def"
import { sheetFixtureData } from "../sheet/fixtures"
import {
	entryModel,
	MAX_ROWS,
	PAGE,
	PullRequestsDef,
	type PullRequestsModel,
	RefreshPullRequests,
} from "./def"
import { pullRequestsImpl } from "./PullRequestsPage"
import type { PullRequestsAnswers } from "./states"

const answer = <A>(given: Answer<A> | undefined) =>
	given === undefined ? Effect.never : "ok" in given ? Effect.succeed(given.ok) : Effect.fail(given.failed)

/** The tab's and the sheet's reads, answered as `answers` says. */
export const pullRequestsFixtureData = (answers: PullRequestsAnswers) =>
	Layer.mergeAll(
		ResolveCodeReviewWindow.toLayer(() => Effect.succeed({ window: WINDOW, nowMs: NOW })),
		GithubStatus.toLayer(() => Effect.succeed(GITHUB)),
		ListCodeReviewReviews.toLayer(() => answer(answers.reviews)),
		GetCodeReviewAnalytics.toLayer(() => Effect.succeed(ANALYTICS)),
		sheetFixtureData(answers.sheet ?? {}),
		RefreshPullRequests.toLayer(() => Effect.void),
		RefreshReviewDetail.toLayer(() => Effect.void),
		RefreshReviewCiRuns.toLayer(() => Effect.void),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const pullRequestsFixtureLayer = (answers: PullRequestsAnswers) =>
	Layer.mergeAll(
		pullRequestsFixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		Outbox.silent,
	)

export const pullRequestsFixtureProps = (orgId: string, answers: PullRequestsAnswers) => ({
	search: answers.search ?? {},
	context: { ...fixtureNativeContext({ orgId, timeZone: "UTC" }), aiCardGate: answers.aiCardGate ?? null },
	media: DESKTOP_MEDIA,
})

/** The Model the answers leave: rows asked for and what the search box holds. */
export const pullRequestsSeed = (answers: PullRequestsAnswers): PullRequestsModel => {
	const entry = entryModel(answers.search ?? {})
	return {
		...entry,
		limit: Num.ReducerMin.combine(Num.multiply(PAGE, Num.sum(1, answers.loadMore ?? 0)), MAX_ROWS),
		searchDraft: answers.draft ?? entry.searchDraft,
		searchGeneration: answers.draft === undefined ? 0 : 1,
	}
}

export const seededPullRequestsPage = (seed: PullRequestsModel) =>
	PullRequestsDef.make({ ...pullRequestsImpl, init: ($) => $.set(seed) })

/** The page on fixtures with the real app requests, for the shell lab, which mounts it as an island. */
export const pullRequestsIslandFixturePage = (answers: PullRequestsAnswers) =>
	seededPullRequestsPage(pullRequestsSeed(answers)).pipe(
		Component.provide([pullRequestsFixtureData(answers), ...appRequestsLayer]),
	)

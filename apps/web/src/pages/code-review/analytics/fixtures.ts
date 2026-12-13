// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Analytics tab on fixture data, for its tests and lab entries: no API, no writes. */
import { Component } from "effect/ui"
import { Effect, Layer, Stream } from "effect"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { GetCodeReviewAnalytics, ResolveCodeReviewWindow } from "../../../queries/code-review"
import { GithubStatus } from "../../../queries/integrations"
import { NOW, WINDOW } from "../fixture-data"
import { analyticsImpl } from "./AnalyticsPage"
import * as Policy from "@maple/domain/policy"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { TrackCodeReview } from "../kit/Opportunity"
import {
	AnalyticsDef,
	type AnalyticsModel,
	ENTRY_MODEL,
	RefreshCodeReview,
	RefreshLandingGithub,
	ReviewLandingOpportunity,
} from "./def"
import { type AnalyticsAnswers, type Answer, failure } from "./states"

const answer = <A>(given: Answer<A> | undefined) =>
	given === undefined ? Effect.never : "ok" in given ? Effect.succeed(given.ok) : Effect.fail(given.failed)

/** The reads, answered as `answers` says; a picked author's list read gets `authors`. */
export const analyticsFixtureData = (answers: AnalyticsAnswers, charts: "fixture" | "real" = "fixture") =>
	Layer.mergeAll(
		ResolveCodeReviewWindow.toLayer(() => Effect.succeed({ window: WINDOW, nowMs: NOW })),
		GithubStatus.toLayer(() => answer(answers.github)),
		GetCodeReviewAnalytics.toLayer(({ query }) =>
			query.author === undefined &&
			answers.search?.author !== undefined &&
			answers.authors !== undefined
				? Effect.succeed(answers.authors)
				: answer(answers.analytics),
		),
		charts === "real"
			? LoadChartRuntime.layer
			: LoadChartRuntime.toLayer(() =>
					answers.isChartReady === true ? Effect.succeed({}) : Effect.never,
				),
		charts === "real"
			? ReadThemeColors.layer
			: ReadThemeColors.toLayer(() => (answers.isChartReady === true ? Stream.make({}) : Stream.never)),
		RefreshCodeReview.toLayer(() => Effect.void),
		ReadSessionGrants.toLayer(() => Effect.succeed(Policy.allPermissions)),
		// The fixture repositories exist nowhere to write to, so the bulk save stays in flight.
		ReviewLandingOpportunity.toLayer(() => Effect.never),
		RefreshLandingGithub.toLayer(() => Effect.void),
		TrackCodeReview.toLayer(() => Effect.void),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const analyticsFixtureLayer = (answers: AnalyticsAnswers) =>
	Layer.mergeAll(
		analyticsFixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The page's props in `orgId` at UTC on a desktop viewport. */
export const analyticsFixtureProps = (orgId: string, answers: AnalyticsAnswers) => ({
	search: answers.search ?? {},
	context: { ...fixtureNativeContext({ orgId, timeZone: "UTC" }), aiCardGate: answers.aiCardGate ?? null },
	media: DESKTOP_MEDIA,
})

/** The Model the answers leave: Reload's spin still running when they say so. */
export const analyticsSeed = (answers: AnalyticsAnswers): AnalyticsModel => {
	const base =
		answers.isReloading === true ? { ...ENTRY_MODEL, refreshVersion: 1, isReloading: true } : ENTRY_MODEL
	return answers.opportunity === undefined
		? base
		: {
				...base,
				opportunity: {
					...base.opportunity,
					phase: answers.opportunity,
					error: answers.opportunity === "failed" ? failure.message : null,
				},
			}
}

/** The page entered over `seed`. */
export const seededAnalyticsPage = (seed: AnalyticsModel) =>
	AnalyticsDef.make({ ...analyticsImpl, init: ($) => $.set(seed) })

/** The page on fixtures with the real app requests, for the shell lab, which mounts it as an island. */
export const analyticsIslandFixturePage = (answers: AnalyticsAnswers) =>
	seededAnalyticsPage(analyticsSeed(answers)).pipe(
		// The chart host and theme load for real there, so the lab draws the charts.
		Component.provide([analyticsFixtureData(answers, "real"), ...appRequestsLayer]),
	)

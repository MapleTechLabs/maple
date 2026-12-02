// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The CI tab on fixture data, for its tests and lab entries: no API, no writes. */
import { Component } from "@effect/ui"
import { Effect, Layer, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	GetCodeReviewCiAnalytics,
	ListCodeReviewCiRuns,
	ResolveCodeReviewWindow,
} from "../../../queries/code-review"
import { GithubStatus } from "../../../queries/integrations"
import type { Answer } from "../analytics/states"
import { NOW, WINDOW } from "../fixture-data"
import { ciImpl } from "./CiPage"
import {
	CiDef,
	type CiModel,
	ENTRY_MODEL,
	filterKeyOf,
	RetryCiAnalytics,
	RetryCiRunsPage,
	runsFilterOf,
} from "./def"
import { RUNS_CURSOR } from "./fixture-data"
import type { CiAnswers } from "./states"

const answer = <A>(given: Answer<A> | undefined) =>
	given === undefined ? Effect.never : "ok" in given ? Effect.succeed(given.ok) : Effect.fail(given.failed)

/** The reads, answered as `answers` says; a picked workflow's list read gets `pipelines`. */
export const ciFixtureData = (answers: CiAnswers, charts: "fixture" | "real" = "fixture") =>
	Layer.mergeAll(
		ResolveCodeReviewWindow.toLayer(() => Effect.succeed({ window: WINDOW, nowMs: NOW })),
		GithubStatus.toLayer(() => answer(answers.github)),
		GetCodeReviewCiAnalytics.toLayer(({ query }) =>
			query.pipeline === undefined &&
			answers.search?.pipeline !== undefined &&
			answers.pipelines !== undefined
				? Effect.succeed(answers.pipelines)
				: answer(answers.analytics),
		),
		ListCodeReviewCiRuns.toLayer(({ query }) =>
			query.cursor === undefined
				? answer(answers.runs)
				: answers.next === "loading"
					? Effect.never
					: answer(answers.next),
		),
		charts === "real"
			? LoadChartRuntime.layer
			: LoadChartRuntime.toLayer(() =>
					answers.isChartReady === true ? Effect.succeed({}) : Effect.never,
				),
		charts === "real"
			? ReadThemeColors.layer
			: ReadThemeColors.toLayer(() => (answers.isChartReady === true ? Stream.make({}) : Stream.never)),
		RetryCiAnalytics.toLayer(() => Effect.void),
		RetryCiRunsPage.toLayer(() => Effect.void),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const ciFixtureLayer = (answers: CiAnswers) =>
	Layer.mergeAll(
		ciFixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The page's props in `orgId` at UTC on a desktop viewport. */
export const ciFixtureProps = (orgId: string, answers: CiAnswers) => ({
	search: answers.search ?? {},
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})

/** The Model the answers leave: "More runs" already followed when they answer the next page. */
export const ciSeed = (answers: CiAnswers): CiModel =>
	answers.next === undefined
		? ENTRY_MODEL
		: {
				...ENTRY_MODEL,
				cursors: [RUNS_CURSOR],
				cursorsFilter: filterKeyOf(
					runsFilterOf(answers.search ?? {}, AsyncResult.success({ window: WINDOW, nowMs: NOW })),
				),
			}

/** The page entered over `seed`. */
export const seededCiPage = (seed: CiModel) => CiDef.make({ ...ciImpl, init: ($) => $.set(seed) })

/** The page on fixtures with the real app requests, for the shell lab, which mounts it as an island. */
export const ciIslandFixturePage = (answers: CiAnswers) =>
	seededCiPage(ciSeed(answers)).pipe(
		// The chart host and theme load for real there, so the lab draws the charts.
		Component.provide([ciFixtureData(answers, "real"), ...appRequestsLayer]),
	)

// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Team tab on fixture data, for its tests and lab entries: no API, no writes. */
import { Component } from "@effect/ui"
import { Effect, Layer } from "effect"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { GetCodeReviewTeam, ResolveCodeReviewWindow } from "../../../queries/code-review"
import { GithubStatus } from "../../../queries/integrations"
import { RefreshCodeReview } from "../analytics/def"
import { NOW, WINDOW } from "../fixture-data"
import { ENTRY_MODEL, TeamDef, type TeamModel } from "./def"
import type { Answer, TeamAnswers } from "./states"
import { teamImpl } from "./TeamPage"

const answer = <A>(given: Answer<A> | undefined) =>
	given === undefined ? Effect.never : "ok" in given ? Effect.succeed(given.ok) : Effect.fail(given.failed)

/** The reads, answered as `answers` says. */
export const teamFixtureData = (answers: TeamAnswers) =>
	Layer.mergeAll(
		ResolveCodeReviewWindow.toLayer(() => Effect.succeed({ window: WINDOW, nowMs: NOW })),
		GithubStatus.toLayer(() => answer(answers.github)),
		GetCodeReviewTeam.toLayer(() => answer(answers.team)),
		RefreshCodeReview.toLayer(() => Effect.void),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const teamFixtureLayer = (answers: TeamAnswers) =>
	Layer.mergeAll(
		teamFixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The page's props in `orgId` at UTC on a desktop viewport. */
export const teamFixtureProps = (orgId: string, answers: TeamAnswers) => ({
	search: answers.search ?? {},
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})

/** The page entered over `seed`. */
export const seededTeamPage = (seed: TeamModel = ENTRY_MODEL) =>
	TeamDef.make({ ...teamImpl, init: ($) => $.set(seed) })

/** The page on fixtures with the real app requests, for the shell lab, which mounts it as an island. */
export const teamIslandFixturePage = (answers: TeamAnswers) =>
	seededTeamPage().pipe(Component.provide([teamFixtureData(answers), ...appRequestsLayer]))

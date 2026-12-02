// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The sources list on fixture data, for its tests and lab entries: no API, no writes. */
import { Component } from "@effect/ui"
import { Effect, Layer } from "effect"
import { appRequestsLayer, Navigate, ShowToast } from "../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../context"
import { Outbox } from "../../outbox"
import { ListSources, ListSourcesUsage, ReadSourcesClock } from "../../queries/sources"
import { ReadSessionGrants } from "../../queries/session-grants"
import { SOURCES_NOW } from "./fixture-data"
import { ResumeSource, RetrySources } from "./list-messages"
import type { ListAnswers } from "./list-states"
import { SourcesListDef, sourcesListImpl } from "./SourcesListPage"

const answer = <A, E>(value: Readonly<{ ok: A }> | Readonly<{ failed: E }> | undefined) =>
	value === undefined ? Effect.never : "ok" in value ? Effect.succeed(value.ok) : Effect.fail(value.failed)

/** The page's data as `answers` has it; Resume never answers unless `resume` is given. */
export const listFixtureData = (
	answers: ListAnswers,
	resume: Layer.Layer<ResumeSource> = ResumeSource.toLayer(() => Effect.never),
) =>
	Layer.mergeAll(
		ReadSourcesClock.toLayer(() => Effect.succeed(SOURCES_NOW)),
		ListSources.toLayer(() => answer(answers.list)),
		ListSourcesUsage.toLayer(() => answer(answers.usage)),
		ReadSessionGrants.toLayer(() => Effect.succeed(answers.grants ?? null)),
		resume,
		RetrySources.toLayer(() => Effect.void),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const listFixtureLayer = (answers: ListAnswers) =>
	Layer.mergeAll(
		listFixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The list's props in `orgId` at UTC on a desktop viewport; a session when `answers` names grants. */
export const listFixtureProps = (orgId: string, answers: ListAnswers) => ({
	search: { q: answers.q },
	context: fixtureNativeContext({ orgId, timeZone: "UTC", requiresSession: answers.grants !== undefined }),
	media: DESKTOP_MEDIA,
})

/** The page entered with the search and the in-flight Resume `answers` names. */
export const seededListPage = (answers: ListAnswers) =>
	SourcesListDef.make({
		...sourcesListImpl,
		init: ($) => $.set({ search: answers.q ?? "", resuming: answers.resuming ?? null }),
	})

/**
 * The page on fixture data with the real app requests: its toasts go out through the island's
 * `Outbox`, as in the app. For the shell lab, which mounts it as an island.
 */
export const listIslandFixturePage = (answers: ListAnswers) =>
	seededListPage(answers).pipe(Component.provide([listFixtureData(answers), ...appRequestsLayer]))

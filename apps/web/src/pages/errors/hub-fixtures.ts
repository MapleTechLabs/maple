/** The errors hub on fixture data, for its tests and lab entries: no API, no writes. */
import type { V2ErrorIssue, V2ErrorIssueServiceCount, V2Investigation } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { Component } from "effect/ui"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { SignalPresences } from "@maple/views/data/signal-presence"
import { Array as Arr, Effect, Layer, Number as Num, Stream } from "effect"
import type { ErrorsSearch } from "../../route/search"
import { appRequestsLayer, Navigate, ShowToast } from "../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../context"
import { Outbox } from "../../outbox"
import {
	GetErrorsSpark,
	GetErrorsSummary,
	GetErrorsVolume,
	ListBusiestErrorIssues,
	ListErrorEnvironments,
	ListErrorInvestigations,
	ListErrorIssuesPage,
	ListErrorServiceCounts,
	ResolveErrorsWindow,
} from "../../queries/errors"
import { ReadSessionGrants } from "../../queries/session-grants"
import { ReadSignalPresence } from "../../queries/users"
import type { ErrorsSummary, IssuePage, ListQuery, SparkSeries, VolumeRow } from "./hub-data"
import { HUB_NOW, HUB_WINDOW } from "./hub-fixture-wire"
import { ReadAlertDestinations } from "../../queries/error-issue"
import { EvaluateHubEscalation, RefreshErrorIssues, RetryErrorsPage, RunHubWrite } from "./hub-messages"
import { entryModel, type HubModel, hubPageImpl, HubDef } from "./HubPage"

/** A read's answer; `null` never answers (still loading). */
type Answer<A> = Effect.Effect<A, LoadFailure> | null

export type HubAnswers = Readonly<{
	presence?: Answer<SignalPresences> | undefined
	summary?: Answer<ErrorsSummary | null> | undefined
	serviceCounts?: Answer<ReadonlyArray<V2ErrorIssueServiceCount>> | undefined
	environments?: Answer<ReadonlyArray<string>> | undefined
	investigations?: Answer<ReadonlyArray<V2Investigation>> | undefined
	/** The impact sort's busiest issues; none ranked when absent. */
	busiest?: Answer<ReadonlyArray<V2ErrorIssue>> | undefined
	/** One page of the list, by its query (`query.cursor` names a later page). */
	page?: ((query: ListQuery) => Answer<IssuePage>) | undefined
	volume?: Answer<ReadonlyArray<VolumeRow>> | undefined
	spark?: Answer<ReadonlyArray<SparkSeries>> | undefined
	/** The session's grants; every permission when absent. */
	grants?: ReadonlyArray<Policy.Permission> | undefined
}>

const orNever = <A>(answer: Answer<A> | undefined): Effect.Effect<A, LoadFailure> => answer ?? Effect.never

/** The hub's reads answered as given, its window fixed; its writes never answer. */
const fixtureData = (answers: HubAnswers) =>
	Layer.mergeAll(
		ResolveErrorsWindow.toLayer(() => Effect.succeed({ window: HUB_WINDOW, nowMs: HUB_NOW })),
		ReadSessionGrants.toLayer(() => Effect.succeed(answers.grants ?? Policy.allPermissions)),
		ReadSignalPresence.toLayer(() => orNever(answers.presence)),
		GetErrorsSummary.toLayer(() => orNever(answers.summary)),
		ListErrorServiceCounts.toLayer(() => orNever(answers.serviceCounts)),
		ListErrorEnvironments.toLayer(() => orNever(answers.environments)),
		ListErrorInvestigations.toLayer(() => orNever(answers.investigations)),
		ListBusiestErrorIssues.toLayer(({ listKey }) =>
			Effect.map(
				orNever(answers.busiest === undefined ? Effect.succeed([]) : answers.busiest),
				(issues) => ({
					listKey,
					ranking: Arr.map(issues, (issue, index) => ({
						fingerprintHash: issue.fingerprint_hash,
						count: Num.subtract(issues.length, index),
					})),
					issues,
				}),
			),
		),
		ListErrorIssuesPage.toLayer(({ query }) => orNever(answers.page?.(query))),
		GetErrorsVolume.toLayer(() => orNever(answers.volume)),
		GetErrorsSpark.toLayer(() => orNever(answers.spark)),
		RunHubWrite.toLayer(() => Effect.never),
		EvaluateHubEscalation.toLayer(() => Effect.never),
		ReadAlertDestinations.toLayer(() => Stream.make([{ id: "dest_oncall", name: "#oncall" }])),
		RefreshErrorIssues.toLayer(() => Effect.void),
		RetryErrorsPage.toLayer(() => Effect.void),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const hubFixtureLayer = (answers: HubAnswers) =>
	Layer.mergeAll(
		fixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The hub's props at UTC on a desktop viewport; `requiresSession` makes it read the grants. */
export const hubFixtureProps = (
	orgId: string,
	search: typeof ErrorsSearch.Type,
	options: Readonly<{ requiresSession?: boolean }> = {},
) => ({
	search,
	context: fixtureNativeContext({
		orgId,
		timeZone: "UTC",
		requiresSession: options.requiresSession ?? false,
	}),
	media: DESKTOP_MEDIA,
})

export type HubSeed = Partial<HubModel>

/** The hub entered with `seed` over its entry Model, as if those messages had already arrived. */
export const seededHubPage = (seed: HubSeed) =>
	HubDef.make({
		...hubPageImpl,
		init: ($) => $.set({ ...entryModel($.props.search), ...seed }),
	})

/**
 * The hub on fixture data with the real app requests: its toasts and navigations go out through
 * the island's `Outbox`, as in the app. For the shell lab, which mounts it as an island.
 */
export const hubIslandFixturePage = (answers: HubAnswers, seed: HubSeed = {}) =>
	seededHubPage(seed).pipe(Component.provide([fixtureData(answers), ...appRequestsLayer]))

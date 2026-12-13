// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The product analytics page on fixture data, for its tests and lab entry: no API, no writes. */
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer } from "effect"
import { appRequestsLayer } from "../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../context"
import {
	type AttributeKeysArgs,
	type BreakdownsArgs,
	type EventNamesArgs,
	type FunnelArgs,
	GetProductAnalyticsBreakdowns,
	GetProductAnalyticsFunnel,
	GetProductAnalyticsFunnelBreakdown,
	GetProductAnalyticsPaths,
	ListProductAnalyticsPages,
	ListProductEventAttributeKeys,
	ListProductEventNames,
	type PagesArgs,
	type PathsArgs,
	ResolveProductAnalyticsWindow,
} from "../../queries/product-analytics"
import type { Search } from "./definition"
import { FIXTURE_WINDOW } from "./fixture-data"
import { RefreshProductAnalytics, RetryProductAnalytics } from "./messages"
import type {
	AttributeKeyRow,
	Breakdowns,
	EventRow,
	FunnelGroupRow,
	FunnelRow,
	PageRow,
	PathsRow,
} from "./rows"

/** One read's answer for its args; `Effect.never` is a read still out. */
type Answer<Args, A> = (args: Args) => Effect.Effect<A, LoadFailure>

export type ProductAnalyticsAnswers = Readonly<{
	breakdowns: Answer<BreakdownsArgs, Breakdowns>
	events: Answer<EventNamesArgs, ReadonlyArray<EventRow>>
	funnel: Answer<FunnelArgs, ReadonlyArray<FunnelRow>>
	funnelBreakdown: Answer<FunnelArgs, ReadonlyArray<FunnelGroupRow>>
	attributeKeys: Answer<AttributeKeysArgs, ReadonlyArray<AttributeKeyRow>>
	pages: Answer<PagesArgs, ReadonlyArray<PageRow>>
	paths: Answer<PathsArgs, ReadonlyArray<PathsRow>>
}>

/** Is this read for the fixture window (and not the one before it)? */
export const isThisWindow = (args: { readonly startTime: string }): boolean =>
	args.startTime === FIXTURE_WINDOW.startTime

/** The reads, the window (always the fixture week) and the refreshes. */
const data = (answers: ProductAnalyticsAnswers) =>
	Layer.mergeAll(
		ResolveProductAnalyticsWindow.toLayer(() => Effect.succeed(FIXTURE_WINDOW)),
		GetProductAnalyticsBreakdowns.toLayer(answers.breakdowns),
		ListProductEventNames.toLayer(answers.events),
		GetProductAnalyticsFunnel.toLayer(answers.funnel),
		GetProductAnalyticsFunnelBreakdown.toLayer(answers.funnelBreakdown),
		ListProductEventAttributeKeys.toLayer(answers.attributeKeys),
		ListProductAnalyticsPages.toLayer(answers.pages),
		GetProductAnalyticsPaths.toLayer(answers.paths),
		RefreshProductAnalytics.toLayer(() => Effect.void),
		RetryProductAnalytics.toLayer(() => Effect.void),
	)

/** The reads with the real app requests, for the shell lab's island. */
export const productAnalyticsIslandLayers = (answers: ProductAnalyticsAnswers) =>
	[data(answers), ...appRequestsLayer] as const

/** The page's props in an org, at `search`, on a desktop. */
export const productAnalyticsFixtureProps = (orgId: string, search: Search) => ({
	search,
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})

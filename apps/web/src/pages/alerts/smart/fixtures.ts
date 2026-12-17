// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Smart Alerts page on fixture data, for its tests and lab entry: no API. */
import type { V2SmartAlertsShadow } from "@maple/domain/http/v2"
import type { SmartAlertsShadowDecisionKind } from "@maple/domain/smart-alerts-shadow"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Component } from "effect/ui"
import { Effect, Layer } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import {
	GetSmartAlertsShadow,
	ListSmartAlertsDecisionsPage,
	RefreshSmartAlerts,
} from "../../../queries/smart-alerts"
import type { SmartAlertsSearch } from "../../../route/search"
import type { SmartAlertsDecisionPage } from "../model/smart/data"
import {
	ENTRY_MODEL,
	SMART_ALERTS_BREADCRUMBS,
	SmartAlertsDef,
	type SmartAlertsModel,
	smartAlertsPageImpl,
} from "./SmartAlertsPage"

/** A read's answer; `null` never answers (still loading). */
type Answer<A> = Effect.Effect<A, LoadFailure> | null

export type SmartAlertsAnswers = Readonly<{
	status: Answer<V2SmartAlertsShadow>
	/** A page of the list, by the filter and the cursor it was asked with. */
	page: (
		decision: SmartAlertsShadowDecisionKind | null,
		cursor: string | null,
	) => Answer<SmartAlertsDecisionPage>
}>

const orNever = <A>(answer: Answer<A>): Effect.Effect<A, LoadFailure> => answer ?? Effect.never

const fixtureData = (answers: SmartAlertsAnswers) =>
	Layer.mergeAll(
		GetSmartAlertsShadow.toLayer(() => orNever(answers.status)),
		ListSmartAlertsDecisionsPage.toLayer(({ decision, cursor }) =>
			orNever(answers.page(decision, cursor)),
		),
		RefreshSmartAlerts.toLayer(() => Effect.void),
	)

/** The page's props at UTC on a desktop viewport, on the filter `search` names. */
export const smartAlertsFixtureProps = (orgId: string, search: typeof SmartAlertsSearch.Type = {}) => ({
	search,
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})

export type SmartAlertsSeed = Partial<SmartAlertsModel>

/** The page entered with `seed` over its entry Model, the clock already read. */
export const seededSmartAlertsPage = (seed: SmartAlertsSeed) =>
	SmartAlertsDef.make({
		...smartAlertsPageImpl,
		init: ($) => $.set({ ...ENTRY_MODEL, ...seed }),
		// No worker reports to a fixture: the minute tick would only move its clock off the rows.
		subscriptions: () => [reportBreadcrumbs(SMART_ALERTS_BREADCRUMBS)],
	})

/** The page on fixture data with the real app requests, for the shell lab. */
export const smartAlertsIslandFixturePage = (answers: SmartAlertsAnswers, seed: SmartAlertsSeed = {}) =>
	seededSmartAlertsPage(seed).pipe(Component.provide([fixtureData(answers), ...appRequestsLayer]))

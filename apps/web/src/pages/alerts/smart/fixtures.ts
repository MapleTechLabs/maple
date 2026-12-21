/** The Smart Alerts page on fixture data, for its tests and lab entry: no API. */
import type { AlertDestinationDocument } from "@maple/domain/http"
import type { AlertIncidentRow } from "@maple/web-data/collections/alerts"
import type {
	V2SmartAlertsSettings,
	V2SmartAlertsSettingsParams,
	V2SmartAlertsShadow,
} from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import type { SmartAlertsShadowDecisionKind } from "@maple/domain/smart-alerts-shadow"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Component } from "effect/ui"
import { Effect, Layer, Stream } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { defaultDestinationForm } from "@maple/web-data/alerts/form-utils"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { destinationFixtureLayer } from "../../../kit/destination-dialog/fixtures"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { AlertIncidentRows } from "../../../queries/overview"
import { WatchEscalationDestinations } from "../../../queries/settings-automation"
import {
	GetSmartAlertsShadow,
	ListSmartAlertsDecisionsPage,
	ReadSmartAlertsSettings,
	RefreshSmartAlerts,
	SaveSmartAlertsSettings,
} from "../../../queries/smart-alerts"
import type { SmartAlertsSearch } from "../../../route/search"
import type { SmartAlertsDecisionPage } from "../model/smart/data"
import { SmartAlertsMessage } from "./messages"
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
	settings: Answer<V2SmartAlertsSettings>
	/** The org's destinations; `null` while the live list has not arrived, `unavailable` once its sync gave up. */
	destinations: ReadonlyArray<AlertDestinationDocument> | "unavailable" | null
	/** The session's grants; every permission without. */
	grants?: ReadonlyArray<Policy.Permission> | undefined
	/** Open or recent incidents from the live collection. */
	incidents?: ReadonlyArray<AlertIncidentRow> | undefined
	/** What a save answers; without one the API stores the lists and answers them back. */
	save?: Answer<V2SmartAlertsSettings> | undefined
}>

/** The API's answer to a save: the lists as sent, stamped with the fixture's clock. */
const stored = (params: V2SmartAlertsSettingsParams, updatedAt: V2SmartAlertsSettings["updated_at"]) =>
	Effect.succeed<V2SmartAlertsSettings>({
		object: "smart_alerts_settings",
		...params,
		updated_at: updatedAt,
	})

const orNever = <A>(answer: Answer<A>): Effect.Effect<A, LoadFailure> => answer ?? Effect.never

const fixtureData = (answers: SmartAlertsAnswers) =>
	Layer.mergeAll(
		GetSmartAlertsShadow.toLayer(() => orNever(answers.status)),
		ListSmartAlertsDecisionsPage.toLayer(({ decision, cursor }) =>
			orNever(answers.page(decision, cursor)),
		),
		ReadSmartAlertsSettings.toLayer(() => orNever(answers.settings)),
		WatchEscalationDestinations.toLayer(() => {
			if (answers.destinations === null) return Stream.never
			return Stream.make(
				answers.destinations === "unavailable"
					? { _tag: "Unavailable" as const }
					: { _tag: "Rows" as const, rows: answers.destinations },
			)
		}),
		ReadSessionGrants.toLayer(() => Effect.succeed(answers.grants ?? Policy.allPermissions)),
		AlertIncidentRows.toLayer(() => Stream.make({ _tag: "Rows" as const, rows: answers.incidents ?? [] })),
		RefreshSmartAlerts.toLayer(() => Effect.void),
		SaveSmartAlertsSettings.toLayer(({ params }) =>
			(answers.save === undefined ? stored(params, null) : orNever(answers.save)).pipe(
				Effect.match({
					onSuccess: (settings) => SmartAlertsMessage.SavedSettings({ settings }),
					onFailure: (failure) => SmartAlertsMessage.FailedSaveSettings({ error: failure.message }),
				}),
			),
		),
	)

/** The page's props at UTC on a desktop viewport, on the filter `search` names; `requiresSession` reads the grants. */
export const smartAlertsFixtureProps = (
	orgId: string,
	search: typeof SmartAlertsSearch.Type = {},
	requiresSession = false,
) => ({
	search,
	context: fixtureNativeContext({ orgId, timeZone: "UTC", requiresSession }),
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
	seededSmartAlertsPage(seed).pipe(
		Component.provide([
			destinationFixtureLayer({ form: defaultDestinationForm() }),
			fixtureData(answers),
			...appRequestsLayer,
		]),
	)

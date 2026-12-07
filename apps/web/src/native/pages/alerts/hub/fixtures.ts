// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The alerts hub on fixture data, for its tests and lab entries: no API, no writes. */
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer, Option, Stream } from "effect"
import { defaultDestinationForm, destinationToFormState } from "@maple/web-data/alerts/form-utils"
import { rowToAlertDestinationDocument } from "@maple/web-data/collections/alerts"
import { hubAt, NOW } from "../../../model/kit/alert-test-rows"
import { appRequestsLayer, Navigate, ReconnectOrgCollections, ShowToast } from "../../../app-requests"
import { Component } from "effect/ui"
import { seededHubPage } from "./HubPage"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { destinationFixtureLayer } from "../../../kit/destination-dialog/fixtures"
import { AlertDestinationLiveRows, SupportedTimeZones } from "../../../queries/alerts"
import {
	AlertDestinationsSnapshot,
	AlertIncidentsSnapshot,
	AlertRulesSnapshot,
	RefreshAlertsSnapshots,
} from "../../../queries/alerts-snapshot"
import { SaveMaintenanceWindow } from "../maintenance-dialog/messages"
import { ListMonitors } from "../../../queries/alerts-core"
import {
	ListEscalationChains,
	ListHubDeliveries,
	ListHubSchedules,
	ListHubSilences,
	ListMaintenanceWindows,
	ListRoutingDeliveries,
	ListServiceNamespaces,
	ListSloRows,
	RefreshHubReads,
} from "../../../queries/alerts-hub"
import { ListOrgMembers } from "../../../queries/oncall"
import { ListAlertFlows, RefreshAlertFlows } from "../../../queries/alert-flows"
import { AlertIncidentRows, AlertRuleRows, AlertRuleStateRows } from "../../../queries/overview"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { SaveSilence } from "../silence-dialog/messages"
import { ENTRY_MODEL, type HubModel, type HubProps } from "./def"
import type { Answer, HubAnswers } from "./states"
import {
	AcknowledgeIncident,
	DeleteChain,
	DeleteDestination,
	DeleteMonitor,
	DeleteSchedule,
	DeleteWindow,
	EndSilence,
	TestDestination,
	ToggleMonitor,
	ToggleRule,
	ToggleWindow,
	UpdateDestination,
} from "./writes"

const read = <A>(answer: Answer<A>) =>
	answer === undefined
		? Effect.never
		: "ok" in answer
			? Effect.succeed(answer.ok)
			: Effect.fail(toLoadFailure(new globalThis.Error(answer.failed)))

const live = <A>(value: ReadonlyArray<A> | undefined, isFailed: boolean) =>
	value !== undefined
		? Stream.make({ _tag: "Rows" as const, rows: value })
		: isFailed
			? Stream.make({ _tag: "Unavailable" as const })
			: Stream.never

/** Every read answered as `answers` says. */
export const hubFixtureData = (answers: HubAnswers) =>
	Layer.mergeAll(
		AlertRuleRows.toLayer(() => live(answers.rules, answers.isSyncFailed === true)),
		AlertIncidentRows.toLayer(() => live(answers.incidents, answers.isSyncFailed === true)),
		AlertRuleStateRows.toLayer(() =>
			answers.states === undefined ? Stream.never : Stream.make(answers.states),
		),
		AlertDestinationLiveRows.toLayer(() =>
			live(
				answers.destinations,
				answers.isDestinationsSyncFailed === true || answers.isSyncFailed === true,
			),
		),
		AlertRulesSnapshot.toLayer(() =>
			read(
				answers.rulesSnapshot ??
					(answers.isSyncFailed === true ? { failed: "Live sync is unavailable." } : undefined),
			),
		),
		AlertIncidentsSnapshot.toLayer(() =>
			read(
				answers.incidentsSnapshot ??
					(answers.isSyncFailed === true ? { failed: "Live sync is unavailable." } : undefined),
			),
		),
		AlertDestinationsSnapshot.toLayer(() =>
			read(
				answers.destinationsSnapshot ??
					(answers.isDestinationsSyncFailed === true || answers.isSyncFailed === true
						? { failed: "Live sync is unavailable." }
						: undefined),
			),
		),
		ReadSessionGrants.toLayer(() =>
			answers.grants === undefined ? Effect.never : Effect.succeed(answers.grants),
		),
		ListHubDeliveries.toLayer(() => read(answers.deliveries)),
		ListRoutingDeliveries.toLayer(() => read(answers.routingDeliveries)),
		ListMonitors.toLayer(() => read(answers.monitors)),
		ListServiceNamespaces.toLayer(() => read(answers.namespaces)),
		ListSloRows.toLayer(() => read(answers.slos)),
		ListEscalationChains.toLayer(() => read(answers.chains)),
		ListHubSchedules.toLayer(() =>
			Effect.map(read(answers.schedules), (schedules) => ({ schedules, readAtMs: NOW })),
		),
		ListOrgMembers.toLayer(() =>
			answers.members === undefined ? Effect.never : Effect.succeed(answers.members),
		),
		ListHubSilences.toLayer(() => read(answers.silences)),
		ListMaintenanceWindows.toLayer(() => read(answers.windows)),
		ListAlertFlows.toLayer(() => read(answers.flows)),
	)

/** The writes: none answers, so a test resolves the ones it checks. */
export const hubFixtureWrites = Layer.mergeAll(
	RefreshHubReads.toLayer(() => Effect.void),
	RefreshAlertsSnapshots.toLayer(() => Effect.void),
	RefreshAlertFlows.toLayer(() => Effect.void),
	SaveSilence.toLayer(() => Effect.never),
	ToggleRule.toLayer(() => Effect.never),
	AcknowledgeIncident.toLayer(() => Effect.never),
	UpdateDestination.toLayer(() => Effect.never),
	TestDestination.toLayer(() => Effect.never),
	DeleteDestination.toLayer(() => Effect.never),
	ToggleMonitor.toLayer(() => Effect.never),
	DeleteMonitor.toLayer(() => Effect.never),
	DeleteChain.toLayer(() => Effect.never),
	DeleteSchedule.toLayer(() => Effect.never),
	EndSilence.toLayer(() => Effect.never),
	ToggleWindow.toLayer(() => Effect.never),
	DeleteWindow.toLayer(() => Effect.never),
)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const hubFixtureLayer = (answers: HubAnswers) =>
	Layer.mergeAll(
		// The dialogs' reads stay pending, as the Foldkit dialogs' did before they answered.
		destinationFixtureLayer({ form: defaultDestinationForm() }),
		SupportedTimeZones.toLayer(() => Effect.never),
		SaveMaintenanceWindow.toLayer(() => Effect.never),
		hubFixtureData(answers),
		hubFixtureWrites,
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		ReconnectOrgCollections.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The page's props at UTC on a desktop viewport; the section and filters as `answers.at` names them. */
export const hubFixtureProps = (orgId: string, answers: HubAnswers): HubProps => {
	const route = hubAt(answers.open === "silence" ? { ...answers.at, sheet: "silence" } : answers.at)
	const context = fixtureNativeContext({
		orgId,
		timeZone: "UTC",
		requiresSession: true,
		hasAlertFlows: answers.hasAlertFlows ?? false,
	})
	return {
		tab: route._tag === "AlertsSection" ? route.section : "inbox",
		search: route.search,
		context: answers.audience === undefined ? context : { ...context, audience: answers.audience },
		media: DESKTOP_MEDIA,
	}
}

const first = <A>(answer: Answer<ReadonlyArray<A>>): A | undefined =>
	answer !== undefined && "ok" in answer ? answer.ok[0] : undefined

/** What the viewer opened, as the Model holds it. */
const openedOf = (answers: HubAnswers): Partial<HubModel> => {
	const chain = first(answers.chains)
	const window = first(answers.windows)
	switch (answers.open) {
		case undefined:
		case "silence":
			return {}
		case "new-destination":
			return { destinationDialog: { form: defaultDestinationForm(), editingId: null } }
		case "edit-destination":
			return Option.match(
				Option.flatMap(
					Option.fromNullishOr(answers.destinations?.[0]),
					rowToAlertDestinationDocument,
				),
				{
					onNone: () => ({}),
					onSome: (destination) => ({
						destinationDialog: {
							form: destinationToFormState(destination),
							editingId: destination.id,
						},
					}),
				},
			)
		case "delete-destination":
			return Option.match(
				Option.flatMap(
					Option.fromNullishOr(answers.destinations?.[0]),
					rowToAlertDestinationDocument,
				),
				{ onNone: () => ({}), onSome: (destination) => ({ confirmDeleteId: destination.id }) },
			)
		case "delete-monitor":
			return { confirmDeleteMonitorId: first(answers.monitors)?.id ?? null }
		case "delete-chain":
			return { confirmDeleteChainId: chain?.id ?? null }
		case "delete-chain-in-use":
			return { confirmDeleteChainId: chain?.id ?? null, isDeleteChainInUse: true }
		case "delete-schedule":
			return { confirmDeleteScheduleId: first(answers.schedules)?.id ?? null }
		case "delete-window":
			return { confirmDeleteWindowId: window?.id ?? null }
		case "edit-window":
			return window === undefined ? {} : { windowDialog: { window } }
		case "new-window":
			return { windowDialog: { window: null } }
	}
}

/** The Model the answers imply: the clock read at `NOW`, the filters typed, the dialog opened. */
export const hubSeed = (answers: HubAnswers, nowMs = NOW): HubModel => ({
	...ENTRY_MODEL,
	nowMs,
	isSnapshotRequested:
		answers.isSyncFailed === true ||
		answers.rulesSnapshot !== undefined ||
		answers.incidentsSnapshot !== undefined,
	isDestinationsSnapshotRequested:
		answers.isSyncFailed === true ||
		answers.isDestinationsSyncFailed === true ||
		answers.destinationsSnapshot !== undefined,
	rulesQuery: answers.rulesQuery ?? "",
	uptimeQuery: answers.uptimeQuery ?? "",
	uptimeStatus: answers.uptimeStatus ?? "all",
	...openedOf(answers),
	openings: answers.open === undefined ? 0 : 1,
})

/** The page on fixtures with the real app requests and a frozen clock, for the shell lab's island. */
export const hubIslandFixturePage = (answers: HubAnswers) =>
	seededHubPage(hubSeed(answers), { isClockFrozen: true }).pipe(
		Component.provide([
			destinationFixtureLayer({ form: defaultDestinationForm() }),
			SupportedTimeZones.toLayer(() => Effect.succeed(LAB_ZONES)),
			SaveMaintenanceWindow.toLayer(() => Effect.never),
			hubFixtureData(answers),
			hubFixtureWrites,
			...appRequestsLayer,
		]),
	)

const LAB_ZONES = ["Europe/Berlin", "Europe/London", "America/New_York", "Asia/Tokyo", "UTC"]

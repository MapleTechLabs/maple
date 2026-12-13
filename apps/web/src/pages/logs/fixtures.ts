// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The logs pages on fixture data, for their tests and lab entries: no API, no writes. */
import { setupPromptFixture } from "../../kit/setup-prompt-fixtures"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { type LogFixtureAnswers, logFixtureLayer } from "@maple/views/logs/fixture-layers"
import type { LogRecord } from "@maple/views/kit/logs/log-row-view"
import { FIXTURE_NOW_MS, FIXTURE_WINDOW } from "@maple/views/logs/fixtures"
import { Number as Num, Array as Arr, Effect, Layer, Result } from "effect"
import type { SavedView } from "../../kit/saved-views/model"
import { appRequestsLayer, CloseRailSheet, Navigate, PinNamespace, ShowToast } from "../../app-requests"
import {
	CreateSavedView,
	DeleteSavedView,
	FetchSavedViews,
	RenameSavedView,
	SavedViewsMessage,
	SetSavedViewVisibility,
	UpdateSavedViewState,
} from "../../kit/SavedViews"
import { ReadCorrelationSeries, ResolveCorrelationWindow } from "../../queries/infra-correlation"
import { ReadResourceAttributeKeys, ResolveLogsWindow } from "../../queries/logs-list"
import { ReadSignalPresence } from "../../queries/users"
import { ReadWhereKeyValues } from "../../queries/where-values"
import type { Search } from "./list-search"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../context"
import { Outbox } from "../../outbox"
import { GetLog } from "../../queries/logs"
import { RetryLog } from "./LogPage"

/** What the log page's read answers: the log, `null` (aged out), a failure, or never. */
export type FixtureLog = Effect.Effect<LogRecord | null, LoadFailure> | null

const logPageData = (log: FixtureLog, panels: LogFixtureAnswers["panels"]) =>
	Layer.mergeAll(
		GetLog.toLayer(() => log ?? Effect.never),
		RetryLog.toLayer(() => Effect.void),
		logFixtureLayer({ panels }),
	)

/** Every service the log page needs, app requests dropped: no root to answer them. */
export const logPageFixtureLayer = (log: FixtureLog, panels: LogFixtureAnswers["panels"] = "answered") =>
	Layer.mergeAll(
		logPageData(log, panels),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		CloseRailSheet.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The data with the real app requests, for the shell lab, which mounts the page as an island. */
export const logPageIslandFixtureLayer = (log: FixtureLog) =>
	[logPageData(log, "answered"), ...appRequestsLayer] as const

export const logPageFixtureProps = (logId: string, orgId = "org_parity") => ({
	logId,
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})

// --- `/logs` --------------------------------------------------------------------------------------

/** What the list page's own reads answer beside the explorer's: presence and the saved views. */
export type LogsListFixture = LogFixtureAnswers &
	Readonly<{
		/** `absent`: the org never sent logs. Default present, last seen an hour before now. */
		presence?: "present" | "absent" | "never" | undefined
		views?: ReadonlyArray<SavedView> | undefined
	}>

const presenceOf = (presence: LogsListFixture["presence"]) =>
	presence === "never"
		? Effect.never
		: Effect.succeed({
				logs:
					presence === "absent"
						? { status: "absent" as const, lastSeenMs: null }
						: { status: "present" as const, lastSeenMs: Num.subtract(FIXTURE_NOW_MS, 3_600_000) },
			})

/** The list page's reads: the fixture window and clock, the explorer's answers, no writes. */
const logsListData = (fixture: LogsListFixture) =>
	Layer.mergeAll(
		ResolveLogsWindow.toLayer(() => Effect.succeed({ window: FIXTURE_WINDOW, nowMs: FIXTURE_NOW_MS })),
		ReadSignalPresence.toLayer(() => presenceOf(fixture.presence)),
		ReadResourceAttributeKeys.toLayer(() => Effect.succeed({ keys: ["k8s.pod.name", "host.name"] })),
		ReadWhereKeyValues.toLayer(() => Effect.succeed([])),
		ResolveCorrelationWindow.toLayer(() => Effect.never),
		ReadCorrelationSeries.toLayer(() => Effect.never),
		FetchSavedViews.toLayer(({ revision }) =>
			Effect.succeed(
				SavedViewsMessage.CompletedFetchViews({
					revision,
					result: Result.succeed(fixture.views ?? []),
				}),
			),
		),
		...Arr.map(SAVED_VIEW_WRITES, (write) => write.toLayer(() => Effect.never)),
		logFixtureLayer(fixture),
		setupPromptFixture(),
	)

const SAVED_VIEW_WRITES = [
	CreateSavedView,
	RenameSavedView,
	UpdateSavedViewState,
	SetSavedViewVisibility,
	DeleteSavedView,
]

/** Every service the list page needs, app requests dropped: no root to answer them. */
export const logsListFixtureLayer = (fixture: LogsListFixture = {}) =>
	Layer.mergeAll(
		logsListData(fixture),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		CloseRailSheet.toLayer(() => Effect.void),
		PinNamespace.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The data with the real app requests, for the shell lab's island. */
export const logsListIslandLayers = (fixture: LogsListFixture = {}) =>
	[logsListData(fixture), ...appRequestsLayer] as const

export const logsListFixtureProps = (
	search: Search,
	pinnedNamespace: string | null = null,
	orgId = "org_parity",
) => ({
	search,
	context: { ...fixtureNativeContext({ orgId, timeZone: "UTC" }), pinnedNamespace },
	media: DESKTOP_MEDIA,
})

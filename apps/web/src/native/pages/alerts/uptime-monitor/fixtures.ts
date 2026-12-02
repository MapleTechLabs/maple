// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The uptime monitor page on fixture data, for its tests and lab entries: no API, no writes. */
import { Component } from "@effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Layer, Stream } from "effect"
import { NOW } from "../../../../page/kit/alert-test-rows"
import { appRequestsLayer, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { AlertDestinationRows, RetrieveUptimeMonitor } from "../../../queries/alerts"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { AlertIncidentRows } from "../../../queries/overview"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { RefreshUptimeMonitor, RefreshUptimeStats, UptimeCheckStats } from "../../../queries/uptime"
import { ENTRY_MODEL, UptimeMonitorDef, type UptimeMonitorModel } from "./def"
import { CheckMonitorNow, ToggleMonitorEnabled } from "./messages"
import { rawMonitorIdOf, statsOf, type UptimeAnswers } from "./states"
import { uptimeMonitorImpl } from "./UptimeMonitorPage"

const read = <A, E>(answer: Readonly<{ ok: A }> | Readonly<{ failed: E }> | undefined) =>
	answer === undefined
		? Effect.never
		: "ok" in answer
			? Effect.succeed(answer.ok)
			: Effect.fail(answer.failed)

const fixtureData = (answers: UptimeAnswers) => {
	const { stats } = answers
	return Layer.mergeAll(
		RetrieveUptimeMonitor.toLayer(() => read(answers.monitor)),
		UptimeCheckStats.toLayer(({ window }) =>
			stats === undefined
				? Effect.never
				: typeof stats !== "string" && "failed" in stats
					? Effect.fail(stats.failed)
					: Effect.succeed({ ...statsOf(stats, window, answers.checkEveryMs), window }),
		),
		AlertDestinationRows.toLayer(() =>
			answers.destinations === undefined ? Stream.never : Stream.make(answers.destinations),
		),
		AlertIncidentRows.toLayer(() =>
			answers.incidents === undefined
				? Stream.never
				: Stream.make({ _tag: "Rows" as const, rows: answers.incidents }),
		),
		ReadSessionGrants.toLayer(() =>
			answers.grants === undefined ? Effect.never : Effect.succeed(answers.grants),
		),
		LoadChartRuntime.toLayer(() =>
			answers.charts === "ready"
				? Effect.succeed({})
				: answers.charts === "failed"
					? Effect.fail(toLoadFailure(new Error("offline")))
					: Effect.never,
		),
		ReadThemeColors.toLayer(() => (answers.charts === "ready" ? Stream.make({}) : Stream.never)),
		RefreshUptimeMonitor.toLayer(() => Effect.void),
		RefreshUptimeStats.toLayer(() => Effect.void),
		ToggleMonitorEnabled.toLayer(() => Effect.never),
		CheckMonitorNow.toLayer(() => Effect.never),
	)
}

/** Every service the page needs, app requests dropped: no root to answer them. */
export const uptimeMonitorFixtureLayer = (answers: UptimeAnswers) =>
	Layer.mergeAll(
		fixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The page's props in `orgId` at UTC on a desktop viewport, on a session. */
export const uptimeMonitorFixtureProps = (orgId: string, answers: UptimeAnswers) => ({
	monitorId: rawMonitorIdOf(answers),
	context: fixtureNativeContext({ orgId, timeZone: "UTC", requiresSession: true }),
	media: DESKTOP_MEDIA,
})

/** The Model the answers' window, filter and edits leave, the clock read at `NOW`. */
export const uptimeMonitorSeed = (answers: UptimeAnswers): UptimeMonitorModel => {
	const entered: UptimeMonitorModel = {
		...ENTRY_MODEL,
		nowMs: NOW,
		window: answers.window ?? ENTRY_MODEL.window,
		checksFilter: answers.checksFilter ?? ENTRY_MODEL.checksFilter,
	}
	return Arr.reduce(answers.edits ?? [], entered, (model, edit) =>
		edit === "toggle"
			? { ...model, isToggling: true }
			: edit === "check"
				? { ...model, isChecking: true }
				: // The fixture's reads end at the clock.
					{ ...model, hoveredCheck: { index: 1, windowEndMs: NOW } },
	)
}

/** The page entered over `seed`, its clock already read. */
export const seededUptimeMonitorPage = (seed: UptimeMonitorModel) =>
	UptimeMonitorDef.make({ ...uptimeMonitorImpl, init: ($) => $.set(seed) })

/** The page on fixtures with the real app requests, for the shell lab, which mounts it as an island. */
export const uptimeMonitorIslandFixturePage = (answers: UptimeAnswers) =>
	seededUptimeMonitorPage(uptimeMonitorSeed(answers)).pipe(
		Component.provide([fixtureData(answers), ...appRequestsLayer]),
	)

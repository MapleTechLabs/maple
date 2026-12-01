// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The logs pages on fixture data, for their tests and lab entries: no API, no writes. */
import type { LoadFailure } from "@maple/views/data/load-failure"
import { type LogFixtureAnswers, logFixtureLayer } from "@maple/views/logs/fixture-layers"
import type { LogRecord } from "@maple/views/ui/logs/log-row-view"
import { Effect, Layer } from "effect"
import { appRequestsLayer, Navigate, ShowToast } from "../../app-requests"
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

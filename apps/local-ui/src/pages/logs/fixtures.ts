// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Local logs page on fixture data, for its tests: no server, no root. */
import { type LogFixtureAnswers, logFixtureLayer } from "@maple/views/logs/fixture-layers"
import { FIXTURE_NOW_MS } from "@maple/views/logs/fixtures"
import { Number as Num, Effect, Layer } from "effect"
import { boundsForRange, snapToMinute } from "../../lib/time"
import type { NativeContext, NativePageProps } from "../../context"
import { RootRequests, Navigate, RefetchedInPlace, RememberRange, RequestPresence } from "../../requests"
import { ResolveLocalLogsWindow } from "./def"

const RANGE = "12h"

/** Local's context at `/logs?<search>`: logs present, last seen an hour before the fixture clock. */
export const fixtureContext = (search = ""): NativeContext => ({
	env: { apiBase: "", port: "4318", otlpEndpoint: "http://127.0.0.1:4318", isHosted: false },
	location: { path: "/logs", search },
	rememberedRange: RANGE,
	timeFormat: { locale: "en-US", timeZone: "UTC" },
	canGoBack: false,
	presence: { logs: { status: "present", lastSeenMs: Num.subtract(FIXTURE_NOW_MS, 3_600_000) } },
	presenceNowMs: FIXTURE_NOW_MS,
	clockMs: 0,
	lastIngestAtMs: null,
})

export const fixtureProps = (search = ""): NativePageProps => ({ context: fixtureContext(search) })

/** The window the Foldkit page anchored on the fixture clock. */
export const FIXTURE_ANCHOR_MS = snapToMinute(FIXTURE_NOW_MS)

/** Every read the page and its pieces make, answered from `answers`; requests dropped. */
export const localLogsFixtureLayer = (answers: LogFixtureAnswers = {}) =>
	Layer.mergeAll(
		ResolveLocalLogsWindow.toLayer(({ range }) =>
			Effect.succeed({ window: boundsForRange(range, FIXTURE_ANCHOR_MS), anchorMs: FIXTURE_ANCHOR_MS }),
		),
		logFixtureLayer(answers),
		Navigate.toLayer(() => Effect.void),
		RememberRange.toLayer(() => Effect.void),
		RefetchedInPlace.toLayer(() => Effect.void),
		RequestPresence.toLayer(() => Effect.void),
		RootRequests.silent,
	)

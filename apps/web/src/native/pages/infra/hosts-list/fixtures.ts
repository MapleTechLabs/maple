// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The hosts list on fixture data, for its tests and lab entries: no API, no writes. */
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer } from "effect"
import { resolveWindow } from "../../../../data/time-range"
import { appRequestsLayer, CloseRailSheet, Navigate, PinNamespace, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import {
	type HostRow,
	ListInfraHosts,
	ReadInstallIngestKey,
	RefreshInfra,
	ResolveInfraWindow,
} from "../../../queries/infra"
import { type HostsAnswers, type HostsSearch, INGEST_KEY, NOW } from "./fixture-data"

/** The window every fixture page resolves: the URL's range against the fixture clock. */
export const fixtureInfraWindow = (nowMs: number = NOW) =>
	ResolveInfraWindow.toLayer(({ startTime, endTime, preset, timeZone }) =>
		Effect.succeed({
			window: resolveWindow({ startTime, endTime, preset, snap: true, timeZone }, nowMs),
			nowMs,
			locale: "en-US",
		}),
	)

/** The install modal's key, answered at once. */
export const fixtureIngestKey = ReadInstallIngestKey.toLayer(() => Effect.succeed(INGEST_KEY))

/** Every app request dropped: no root to answer them. */
export const silentRequests = Layer.mergeAll(
	ShowToast.toLayer(() => Effect.void),
	Navigate.toLayer(() => Effect.void),
	CloseRailSheet.toLayer(() => Effect.void),
	PinNamespace.toLayer(() => Effect.void),
	Outbox.silent,
)

const hostsEffect = (answers: HostsAnswers): Effect.Effect<ReadonlyArray<HostRow>, LoadFailure> =>
	answers.hosts === undefined
		? Effect.never
		: "ok" in answers.hosts
			? Effect.succeed(answers.hosts.ok)
			: Effect.fail(answers.hosts.failed)

const hostsData = (answers: HostsAnswers) =>
	Layer.mergeAll(
		fixtureInfraWindow(),
		ListInfraHosts.toLayer(() => hostsEffect(answers)),
		fixtureIngestKey,
		RefreshInfra.toLayer(() => Effect.void),
	)

/** Every service the hosts list needs, app requests dropped. */
export const hostsFixtureLayer = (answers: HostsAnswers) => Layer.mergeAll(hostsData(answers), silentRequests)

/** The reads with the real app requests, for the shell lab's island. */
export const hostsIslandLayers = (answers: HostsAnswers) => [hostsData(answers), ...appRequestsLayer] as const

/** The page's props on `search`, in UTC, on a desktop viewport. */
export const hostsFixtureProps = (orgId: string, search: HostsSearch) => ({
	search,
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})

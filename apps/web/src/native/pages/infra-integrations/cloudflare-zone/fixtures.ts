// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Cloudflare zone page on fixture data, for its tests and lab entries: no API, no writes. */
import { Effect, Layer, Stream } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { ReadCloudflareUsage } from "../../../queries/cloudflare-infra"
import {
	ReadCloudflareFilteredZones,
	ReadCloudflareTopTraffic,
	ReadCloudflareZoneBreakdown,
	ReadCloudflareZoneDetail,
	ReadCloudflareZoneDns,
	ReadCloudflareZoneFacets,
	ReadCloudflareZoneSecurity,
	RetryCloudflareBreakdown,
	RetryCloudflareTopTraffic,
} from "../../../queries/cloudflare-zone"
import { CloudflareStatus } from "../../../queries/integrations"
import { fixtureInfraWindow, silentRequests } from "../../infra/hosts-list/fixtures"
import { answerEffect } from "../aws-list/fixtures"
import { cloudflareRefreshes } from "../cloudflare-list/fixtures"
import { NOW, ZONE, type ZoneAnswers } from "./fixture-data"

const zoneData = (answers: ZoneAnswers, isLab: boolean) =>
	Layer.mergeAll(
		fixtureInfraWindow(NOW),
		CloudflareStatus.toLayer(() => answerEffect(answers.status)),
		ReadCloudflareUsage.toLayer(() => Effect.never),
		ReadCloudflareZoneDetail.toLayer(() => answerEffect(answers.detail)),
		ReadCloudflareZoneDns.toLayer(() => answerEffect(answers.dns)),
		ReadCloudflareZoneSecurity.toLayer(() => answerEffect(answers.security)),
		ReadCloudflareZoneFacets.toLayer(() => answerEffect(answers.facets)),
		ReadCloudflareFilteredZones.toLayer(() => answerEffect(answers.zones)),
		ReadCloudflareZoneBreakdown.toLayer(() => answerEffect(answers.breakdown)),
		ReadCloudflareTopTraffic.toLayer(() => answerEffect(answers.liveTraffic)),
		answers.charts === false
			? Layer.mergeAll(
					LoadChartRuntime.toLayer(() => Effect.never),
					ReadThemeColors.toLayer(() => Stream.never),
				)
			: isLab
				? Layer.mergeAll(LoadChartRuntime.layer, ReadThemeColors.layer)
				: Layer.mergeAll(
						LoadChartRuntime.toLayer(() => Effect.succeed({})),
						ReadThemeColors.toLayer(() => Stream.make({})),
					),
		cloudflareRefreshes,
		RetryCloudflareBreakdown.toLayer(() => Effect.void),
		RetryCloudflareTopTraffic.toLayer(() => Effect.void),
	)

/** Every service the zone page needs, app requests dropped. */
export const zoneFixtureLayer = (answers: ZoneAnswers) =>
	Layer.mergeAll(zoneData(answers, false), silentRequests)

/** The reads with the real chart env and app requests, for the shell lab's island. */
export const zoneIslandLayers = (answers: ZoneAnswers) =>
	[zoneData(answers, true), ...appRequestsLayer] as const

/** The page's props for the answers' zone, in UTC, on a desktop viewport. */
export const zoneFixtureProps = (orgId: string, answers: ZoneAnswers) => ({
	zoneName: ZONE,
	search: answers.search ?? {},
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})

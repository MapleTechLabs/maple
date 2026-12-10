// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Cloudflare list on fixture data, for its tests and lab entries: no API, no writes. */
import { Effect, Layer, Stream } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	ReadCloudflarePlatform,
	ReadCloudflareUsage,
	ReadCloudflareWorkers,
	ReadCloudflareZones,
	ReadCloudflareZoneSeries,
	RefreshCloudflareIngest,
	RefreshCloudflareInfra,
} from "../../../queries/cloudflare-infra"
import { CloudflareStatus } from "../../../queries/integrations"
import { fixtureInfraWindow, silentRequests } from "../../infra/hosts-list/fixtures"
import { answerEffect } from "../aws-list/fixtures"
import { type CloudflareAnswers, type CloudflareSearch, NOW } from "./fixture-data"

/** The chart library loaded and no theme colours, answered at once. */
export const fixtureChartEnv = Layer.mergeAll(
	LoadChartRuntime.toLayer(() => Effect.succeed({})),
	ReadThemeColors.toLayer(() => Stream.make({})),
)

/** The writes that only invalidate, answered at once. */
export const cloudflareRefreshes = Layer.mergeAll(
	RefreshCloudflareIngest.toLayer(() => Effect.void),
	RefreshCloudflareInfra.toLayer(() => Effect.void),
)

const listData = (answers: CloudflareAnswers, chartEnv: typeof fixtureChartEnv = fixtureChartEnv) =>
	Layer.mergeAll(
		fixtureInfraWindow(NOW),
		CloudflareStatus.toLayer(() => answerEffect(answers.status)),
		ReadCloudflareUsage.toLayer(() => answerEffect(answers.usage)),
		ReadCloudflareZones.toLayer(() => answerEffect(answers.zones)),
		ReadCloudflareZoneSeries.toLayer(() => answerEffect(answers.timeseries)),
		ReadCloudflareWorkers.toLayer(() => answerEffect(answers.workers)),
		ReadCloudflarePlatform.toLayer(() => answerEffect(answers.platform)),
		chartEnv,
		cloudflareRefreshes,
	)

/** Every service the Cloudflare list needs, app requests dropped. */
export const cloudflareFixtureLayer = (answers: CloudflareAnswers) =>
	Layer.mergeAll(listData(answers), silentRequests)

/** The reads with the real chart env and app requests, for the shell lab's island: the sparklines draw. */
export const cloudflareIslandLayers = (answers: CloudflareAnswers) =>
	[
		listData(answers, Layer.mergeAll(LoadChartRuntime.layer, ReadThemeColors.layer)),
		...appRequestsLayer,
	] as const

/** The page's props on `search`, in UTC, on a desktop viewport. */
export const cloudflareFixtureProps = (orgId: string, search: CloudflareSearch) => ({
	search,
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})

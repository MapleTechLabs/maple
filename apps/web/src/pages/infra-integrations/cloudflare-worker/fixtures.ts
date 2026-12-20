/** The Cloudflare Worker page on fixture data, for its tests and lab entries: no API, no writes. */
import { Effect, Layer, Stream } from "effect"
import { appRequestsLayer } from "../../../app-requests"

import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	ReadCloudflarePlatform,
	ReadCloudflareReleases,
	ReadCloudflareUsage,
	ReadCloudflareWorkerDetail,
	ReadCloudflareWorkers,
} from "../../../queries/cloudflare-infra"
import { CloudflareStatus } from "../../../queries/integrations"
import { fixtureInfraWindow } from "../../infra/hosts-list/fixtures"
import { answerEffect } from "../aws-list/fixtures"
import { cloudflareRefreshes } from "../cloudflare-list/fixtures"
import { NOW, type WorkerAnswers } from "./fixture-data"

const workerData = (answers: WorkerAnswers, isLab: boolean) =>
	Layer.mergeAll(
		fixtureInfraWindow(NOW),
		CloudflareStatus.toLayer(() => answerEffect(answers.status)),
		ReadCloudflareUsage.toLayer(() => Effect.never),
		ReadCloudflareWorkerDetail.toLayer(() => answerEffect(answers.detail)),
		ReadCloudflareWorkers.toLayer(() => answerEffect(answers.workers)),
		ReadCloudflarePlatform.toLayer(() => answerEffect(answers.platform)),
		ReadCloudflareReleases.toLayer(() => answerEffect(answers.releases)),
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
	)

/** The reads with the real chart env and app requests, for the shell lab's island. */
export const workerIslandLayers = (answers: WorkerAnswers) =>
	[workerData(answers, true), ...appRequestsLayer] as const

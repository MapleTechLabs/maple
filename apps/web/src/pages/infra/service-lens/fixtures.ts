// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The service lens on fixture data, for its tests and lab entries: no API, no writes. */
import { Effect, Layer } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { RefreshInfra } from "../../../queries/infra"
import {
	ListInfraPods,
	ListLensServiceNames,
	ListServiceWorkloads,
	ReadLensServiceOverview,
	ReadWorkloadSeries,
	RetryInfraPods,
	RetryLensOverview,
} from "../../../queries/kubernetes"
import { fixtureChartEnv } from "../container-detail/fixtures"
import { answerEffect } from "../containers-list/fixtures"
import { fixtureInfraWindow, silentRequests } from "../hosts-list/fixtures"
import type { ServiceLensAnswers } from "./fixture-data"

const lensData = (answers: ServiceLensAnswers) =>
	Layer.mergeAll(
		fixtureInfraWindow(),
		ListLensServiceNames.toLayer(() => answerEffect(answers.names)),
		// One read serves the rail (every name) and the picked service's link (its name alone).
		ListServiceWorkloads.toLayer(({ services }) =>
			answerEffect(
				services.length === 1 && services[0] === answers.serviceName
					? answers.linked
					: answers.workloads,
			),
		),
		ReadLensServiceOverview.toLayer(() => answerEffect(answers.overview)),
		ReadWorkloadSeries.toLayer(() => answerEffect(answers.cpu)),
		ListInfraPods.toLayer(() => answerEffect(answers.pods)),
		fixtureChartEnv,
		RefreshInfra.toLayer(() => Effect.void),
		RetryLensOverview.toLayer(() => Effect.void),
		RetryInfraPods.toLayer(() => Effect.void),
	)

/** Every service the lens needs, app requests dropped. */
export const serviceLensFixtureLayer = (answers: ServiceLensAnswers) =>
	Layer.mergeAll(lensData(answers), silentRequests)

/** The reads with the real app requests, for the shell lab's island. */
export const serviceLensIslandLayers = (answers: ServiceLensAnswers) =>
	[lensData(answers), ...appRequestsLayer] as const

/** The page's props for the fixture answers, in UTC, on a desktop viewport. */
export const serviceLensFixtureProps = (orgId: string, answers: ServiceLensAnswers) => ({
	serviceName: answers.serviceName ?? null,
	search: answers.search ?? {},
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})

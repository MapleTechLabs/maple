// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The AWS resource page on fixture data, for its tests and lab entries: no API, no writes. */
import { Effect, Layer, Stream } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import {
	ReadAwsSeries,
	ReadTracedServices,
	RefreshAwsInfra,
	RetryAwsSeries,
} from "../../../queries/aws-infra"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { fixtureInfraWindow, silentRequests } from "../../infra/hosts-list/fixtures"
import { answerEffect } from "../aws-list/fixtures"
import { type AwsResourceAnswers, NOW } from "./fixture-data"

const resourceData = (answers: AwsResourceAnswers) =>
	Layer.mergeAll(
		fixtureInfraWindow(NOW),
		ReadAwsSeries.toLayer(() => answerEffect(answers.series)),
		ReadTracedServices.toLayer(() => answerEffect(answers.traced)),
		LoadChartRuntime.toLayer(() => (answers.charts === false ? Effect.never : Effect.succeed({}))),
		ReadThemeColors.toLayer(() => (answers.charts === false ? Stream.never : Stream.make({}))),
		RefreshAwsInfra.toLayer(() => Effect.void),
		RetryAwsSeries.toLayer(() => Effect.void),
	)

/** Every service the resource page needs, app requests dropped. */
export const awsResourceFixtureLayer = (answers: AwsResourceAnswers) =>
	Layer.mergeAll(resourceData(answers), silentRequests)

/** The reads with the real app requests, for the shell lab's island. */
export const awsResourceIslandLayers = (answers: AwsResourceAnswers) =>
	[resourceData(answers), ...appRequestsLayer] as const

/** The page's props for the answers' resource, in UTC, on a desktop viewport. */
export const awsResourceFixtureProps = (orgId: string, answers: AwsResourceAnswers) => ({
	kind: answers.kind ?? "ecs",
	name: answers.name ?? "payments-api",
	search: answers.search ?? {},
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})

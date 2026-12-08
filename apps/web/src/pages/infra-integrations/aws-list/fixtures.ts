// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The AWS list on fixture data, for its tests and lab entries: no API, no writes. */
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import {
	ReadAwsFleet,
	ReadAwsSparks,
	ReadTracedServices,
	RefreshAwsInfra,
	RetryAwsFleet,
	RetryAwsStatus,
} from "../../../queries/aws-infra"
import { AwsStatus } from "../../../queries/integrations"
import { fixtureInfraWindow, silentRequests } from "../../infra/hosts-list/fixtures"
import { type Answer, type AwsAnswers, type AwsSearch, NOW } from "./fixture-data"

/** An answer as a read: unset never answers (loading). */
export const answerEffect = <A>(answer: Answer<A> | undefined): Effect.Effect<A, LoadFailure> =>
	answer === undefined
		? Effect.never
		: "ok" in answer
			? Effect.succeed(answer.ok)
			: Effect.fail(answer.failed)

/** The writes that only invalidate, answered at once. */
export const awsRetries = Layer.mergeAll(
	RefreshAwsInfra.toLayer(() => Effect.void),
	RetryAwsFleet.toLayer(() => Effect.void),
	RetryAwsStatus.toLayer(() => Effect.void),
)

const awsData = (answers: AwsAnswers) =>
	Layer.mergeAll(
		fixtureInfraWindow(NOW),
		AwsStatus.toLayer(() => answerEffect(answers.status)),
		ReadAwsFleet.toLayer(() => answerEffect(answers.fleet)),
		ReadAwsSparks.toLayer(() => answerEffect(answers.sparks)),
		ReadTracedServices.toLayer(() => answerEffect(answers.traced)),
		awsRetries,
	)

/** Every service the AWS list needs, app requests dropped. */
export const awsFixtureLayer = (answers: AwsAnswers) => Layer.mergeAll(awsData(answers), silentRequests)

/** The reads with the real app requests, for the shell lab's island. */
export const awsIslandLayers = (answers: AwsAnswers) => [awsData(answers), ...appRequestsLayer] as const

/** The page's props on `search`, in UTC, on a desktop viewport. */
export const awsFixtureProps = (orgId: string, search: AwsSearch) => ({
	search,
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})

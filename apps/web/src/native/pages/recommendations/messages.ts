// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The recommendation page's messages, and the writes that answer with them. */
import { RecommendationIssueId } from "@maple/domain/http"
import { V2AttributeMapping, V2AttributeMappingCreateParams } from "@maple/domain/http/v2"
import { Command, UiSchema } from "@effect/ui"
import { Clock, Effect, Schema } from "effect"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { MapleApiV2Client } from "../../../platform/api-clients"
import { AttributeMappingsTag, RecommendationsTag } from "../../queries/recommendations"

export const RecommendationMessage = UiSchema.TaggedEnum({
	ReadClock: { nowMs: Schema.Number },
	ClickedRetry: {},
	ClickedApply: {},
	ClickedDismiss: {},
	ClickedReopen: {},
	SucceededApply: { mapping: V2AttributeMapping },
	FailedApply: { failure: LoadFailure },
	SucceededDismiss: {},
	FailedDismiss: { failure: LoadFailure },
	SucceededReopen: {},
	FailedReopen: { failure: LoadFailure },
	CopiedMapping: {},
	FailedCopyMapping: {},
	/** The context rail's sheet below `lg` asked to close. */
	ClosedRailSheet: {},
})
export type RecommendationMessage = typeof RecommendationMessage.Type

/** The clock, read once on entry for the rail's relative time. */
export const ReadClock = Command.make("recommendations/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => RecommendationMessage.ReadClock({ nowMs })),
)

/** Applies a rename: an ingest mapping from the deprecated key to the canonical one. */
export class CreateMapping extends Command.Service<CreateMapping>()("recommendations/CreateMapping", {
	args: { payload: V2AttributeMappingCreateParams },
	success: RecommendationMessage,
	invalidates: () => [RecommendationsTag, AttributeMappingsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ payload }) =>
				client.attributeMappings.create({ payload }).pipe(
					Effect.match({
						onSuccess: (mapping) => RecommendationMessage.SucceededApply({ mapping }),
						onFailure: (error) =>
							RecommendationMessage.FailedApply({ failure: toLoadFailure(error) }),
					}),
				)
		}),
	)
}

export class DismissRecommendation extends Command.Service<DismissRecommendation>()(
	"recommendations/Dismiss",
	{
		args: { id: RecommendationIssueId },
		success: RecommendationMessage,
		invalidates: () => [RecommendationsTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ id }) =>
				client.instrumentationRecommendations.dismiss({ params: { id } }).pipe(
					Effect.match({
						onSuccess: () => RecommendationMessage.SucceededDismiss(),
						onFailure: (error) =>
							RecommendationMessage.FailedDismiss({ failure: toLoadFailure(error) }),
					}),
				)
		}),
	)
}

export class ReopenRecommendation extends Command.Service<ReopenRecommendation>()("recommendations/Reopen", {
	args: { id: RecommendationIssueId },
	success: RecommendationMessage,
	invalidates: () => [RecommendationsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ id }) =>
				client.instrumentationRecommendations.reopen({ params: { id } }).pipe(
					Effect.match({
						onSuccess: () => RecommendationMessage.SucceededReopen(),
						onFailure: (error) =>
							RecommendationMessage.FailedReopen({ failure: toLoadFailure(error) }),
					}),
				)
		}),
	)
}

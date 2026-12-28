/** The ingest rule editor's writes and retries. */
import { Command } from "effect/ui"
import { IngestRuleId } from "@maple/domain"
import { V2IngestRuleCreateParams } from "@maple/domain/http/v2"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { MapleApiV2Client } from "../../../platform/api-clients"
import { IngestRulesRetryTag, IngestRulesTag } from "../../../queries/settings-ingestion"
import {
	IngestRuleEstimateTag,
	IngestRuleImpactTag,
	IngestRuleSamplesTag,
} from "../../../queries/settings-ingest-rule"
import { IngestRuleMessage as Msg } from "./model"

/** Creates the rule (`editingId` null) or saves the edited one; the rule list reads again. */
export class SaveIngestRule extends Command.Service<SaveIngestRule>()("ingest-rule/SaveIngestRule", {
	args: { editingId: Schema.NullOr(IngestRuleId), payload: V2IngestRuleCreateParams },
	success: Msg,
	invalidates: () => [IngestRulesTag, IngestRulesRetryTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ editingId, payload }) =>
					(editingId === null
						? client.ingestRules.create({ payload })
						: client.ingestRules.update({ params: { id: editingId }, payload })
					).pipe(
						Effect.match({
							onSuccess: () => Msg.SucceededSave({ isEnabled: payload.enabled !== false }),
							onFailure: (error) => Msg.FailedSave({ failure: toLoadFailure(error) }),
						}),
					),
		),
	)
}

/** Try again on the saved rule the form opens on. */
export class RetryRule extends Command.Service<RetryRule>()("ingest-rule/RetryRule", {
	invalidates: () => [IngestRulesTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Try again on the preview: the samples read again. */
export class RetryPreview extends Command.Service<RetryPreview>()("ingest-rule/RetryPreview", {
	invalidates: () => [IngestRuleSamplesTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Try again on the impact panel. */
export class RetryImpact extends Command.Service<RetryImpact>()("ingest-rule/RetryImpact", {
	invalidates: () => [IngestRuleImpactTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Try again on the 24 hour count. */
export class RetryEstimate extends Command.Service<RetryEstimate>()("ingest-rule/RetryEstimate", {
	invalidates: () => [IngestRuleEstimateTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

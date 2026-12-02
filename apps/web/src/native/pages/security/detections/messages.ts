// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Detections page's messages, and the writes that answer with them. */
import { AlertRuleId } from "@maple/domain/http"
import { Command, UiSchema } from "@effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { deleteDetection, updateDetection } from "../../../../page/security/kit/detection-api"
import { MapleInternalApiClient } from "../../../../platform/api-clients"
import { DetectionsTag } from "../../../queries/security-detections"

export const DetectionsMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ClickedEdit: { id: AlertRuleId },
	ToggledDetection: { id: AlertRuleId },
	SucceededToggle: { id: AlertRuleId },
	FailedToggle: { id: AlertRuleId, failure: LoadFailure },
	ClickedDelete: { id: AlertRuleId },
	/** Escape or Cancel on the delete dialog. */
	ClosedDeleteDialog: {},
	ClickedConfirmDelete: {},
	SucceededDelete: {},
	FailedDelete: { failure: LoadFailure },
	/** The rail's sheet below `lg` asked to close. */
	ClosedRailSheet: {},
})
export type DetectionsMessage = typeof DetectionsMessage.Type

/** Try again: the list refetches. */
export class RetryDetections extends Command.Service<RetryDetections>()("securityDetections/Retry", {
	invalidates: () => [DetectionsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Turns one detection on or off; the list refetches what the API stored. */
export class SaveDetectionEnabled extends Command.Service<SaveDetectionEnabled>()(
	"securityDetections/Toggle",
	{
		args: { id: AlertRuleId, enabled: Schema.Boolean },
		success: DetectionsMessage,
		invalidates: () => [DetectionsTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ id, enabled }) =>
					updateDetection(id, { enabled }).pipe(
						Effect.provideService(MapleInternalApiClient, client),
						Effect.match({
							onSuccess: () => DetectionsMessage.SucceededToggle({ id }),
							onFailure: (error) =>
								DetectionsMessage.FailedToggle({ id, failure: toLoadFailure(error) }),
						}),
					),
		),
	)
}

/** Deletes the detection's rule, and its incidents with it. */
export class DeleteDetection extends Command.Service<DeleteDetection>()("securityDetections/Delete", {
	args: { id: AlertRuleId },
	success: DetectionsMessage,
	invalidates: () => [DetectionsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ id }) =>
					deleteDetection(id).pipe(
						Effect.provideService(MapleInternalApiClient, client),
						Effect.match({
							onSuccess: () => DetectionsMessage.SucceededDelete(),
							onFailure: (error) =>
								DetectionsMessage.FailedDelete({ failure: toLoadFailure(error) }),
						}),
					),
		),
	)
}

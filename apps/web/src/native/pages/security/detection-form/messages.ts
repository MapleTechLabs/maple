// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The detection editor's messages, and the save that answers with them. */
import {
	AlertDestinationId,
	AlertRuleId,
	AlertSeverity,
	AuditDetectionCreateRequest,
} from "@maple/domain/http"
import { Command, UiSchema } from "@effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { createDetection, updateDetection } from "../../../../page/security/kit/detection-api"
import { MapleInternalApiClient } from "../../../../platform/api-clients"
import { DetectionsTag } from "../../../queries/security-detections"
import { SelectField, TextField } from "./form"

export const DetectionFormMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	PickedTemplate: { id: Schema.String },
	ChangedText: { field: TextField, value: Schema.String },
	ChangedSelect: { field: SelectField, value: Schema.String },
	PickedSeverity: { severity: AlertSeverity },
	ToggledEnabled: {},
	RemovedDestination: { id: AlertDestinationId },
	PickedDestination: { id: Schema.String },
	ClickedSave: {},
	SucceededSave: {},
	FailedSave: { failure: LoadFailure },
})
export type DetectionFormMessage = typeof DetectionFormMessage.Type

/** Try again: the org's detections, which hold the edited one, read again. */
export class RetryDetectionForm extends Command.Service<RetryDetectionForm>()("securityDetectionForm/Retry", {
	invalidates: () => [DetectionsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Creates the detection, or replaces the edited one's fields; the list reads again after. */
export class SaveDetection extends Command.Service<SaveDetection>()("securityDetectionForm/Save", {
	args: { editingId: Schema.NullOr(AlertRuleId), payload: AuditDetectionCreateRequest },
	error: LoadFailure,
	invalidates: () => [DetectionsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ editingId, payload }) =>
					(editingId === null
						? createDetection(payload)
						: updateDetection(editingId, payload)
					).pipe(
						Effect.provideService(MapleInternalApiClient, client),
						Effect.asVoid,
						Effect.mapError(toLoadFailure),
					),
		),
	)
}

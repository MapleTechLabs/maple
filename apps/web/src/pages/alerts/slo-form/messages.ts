/** The SLO form's messages, and the writes that answer with them. */
import { SloId, SloLatencyThresholdMs, SloWindowDays } from "@maple/domain"
import { AlertDestinationId } from "@maple/domain/http"
import { V2Slo } from "@maple/domain/http/v2"
import { Command, UiSchema } from "effect/ui"
import { Effect, Schema } from "effect"
import { LoadFailure } from "@maple/views/data/load-failure"
import { trackProduct } from "../../../data/analytics"
import { MapleApiV2Client } from "../../../platform/api-clients"
import { saveSlo } from "../model/shared/slo-commands"
import { SliType, TargetPick, TextField, Tier } from "./form"
import { RecentServiceNamesTag, SlosTag } from "../../../queries/alerts"

export const SloFormMessage = UiSchema.TaggedEnum({
	ChangedText: { field: TextField, value: Schema.String },
	PickedSliType: { sliType: SliType },
	PickedThreshold: { thresholdMs: SloLatencyThresholdMs },
	PickedTarget: { target: TargetPick },
	PickedWindow: { windowDays: SloWindowDays },
	ToggledAlerting: {},
	RemovedDestination: { tier: Tier, id: AlertDestinationId },
	/** A tier's "Add destination" menu picked one. */
	PickedDestination: { tier: Tier, id: Schema.String },
	ClickedRetry: {},
	ClickedRetryServices: {},
	ClickedSave: {},
	SucceededSave: { slo: V2Slo },
	FailedSave: { failure: LoadFailure },
})
export type SloFormMessage = typeof SloFormMessage.Type

/** Reads the services to pick from again. */
export class RetryServices extends Command.Service<RetryServices>()("sloForm/RetryServices", {
	invalidates: () => [RecentServiceNamesTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Creates the SLO, or updates `editingId`; the raw payload is validated before it is sent. */
export class SaveSlo extends Command.Service<SaveSlo>()("sloForm/Save", {
	args: { editingId: Schema.NullOr(SloId), payload: Schema.Unknown },
	success: SloFormMessage,
	invalidates: () => [SlosTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ editingId, payload }) =>
					saveSlo(editingId, payload).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: (slo) => SloFormMessage.SucceededSave({ slo }),
							onFailure: (failure) => SloFormMessage.FailedSave({ failure }),
						}),
					),
		),
	)
}

/** A created SLO is the `slo_created` product event. */
export class TrackSloCreated extends Command.Service<TrackSloCreated>()("sloForm/TrackCreated", {}) {
	static readonly layer = this.toLayer(() => trackProduct("slo_created"))
}

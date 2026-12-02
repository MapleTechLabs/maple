// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The silence dialog's props, messages, events and the write that saves a silence. */
import { SelectionCause } from "@maple/views/kit/Combobox"
import { V2AlertSilence, V2AlertSilenceMatchers } from "@maple/domain/http/v2"
import { Command, UiSchema } from "@effect/ui"
import { Clock, DateTime, Effect, Schema } from "effect"
import { createSilence } from "../../../../page/alerts/shared/silences"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { SilencesTag } from "../../../queries/alerts-core"
import { Scope, ScopeField, SilenceDuration, silenceEndMs } from "./form"

const Suggestions = Schema.Struct({
	services: Schema.Array(Schema.String),
	tags: Schema.Array(Schema.String),
	environments: Schema.Array(Schema.String),
})

export const SilenceDialogProps = Schema.Struct({
	/** The panel's id; each chips input's id starts with it. */
	id: Schema.String,
	open: Schema.Boolean,
	/** A fixed scope, or `Typed` for the chips; read when the dialog mounts (key it per opening). */
	scope: Scope,
	timeZone: Schema.String,
	/** The wall clock when it opened: a custom end is checked against it. */
	nowMs: Schema.Number,
	suggestions: Schema.optional(Suggestions),
})
export type SilenceDialogProps = typeof SilenceDialogProps.Type

export const SilenceDialogMessage = UiSchema.TaggedEnum({
	RequestedClose: {},
	ChangedReason: { value: Schema.String },
	ChangedDuration: { duration: SilenceDuration },
	ChangedUntil: { value: Schema.String },
	/** A chips field's new selection, and what changed it (only Enter or a pick enters typed text). */
	ChangedChips: { field: ScopeField, selected: Schema.Array(Schema.String), cause: SelectionCause },
	TypedChip: { field: ScopeField, value: Schema.String },
	ClickedSave: {},
	SucceededSave: { silence: V2AlertSilence },
	FailedSave: { message: Schema.String },
})
export type SilenceDialogMessage = typeof SilenceDialogMessage.Type

export const SilenceDialogEvents = UiSchema.TaggedEnum({
	/** Escape, the backdrop, the close button or Cancel. */
	Closed: {},
	/** Saved: the page says so and shows it. */
	Created: { silence: V2AlertSilence },
	/** The save failed; the panel stays open for another try. */
	Failed: { message: Schema.String },
})
export type SilenceDialogEvents = typeof SilenceDialogEvents.Type

/** Creates the silence, ending when `duration` says, read against the clock at the save. */
export class SaveSilence extends Command.Service<SaveSilence>()("silenceDialog/Save", {
	args: {
		reason: Schema.String,
		matchers: V2AlertSilenceMatchers,
		duration: SilenceDuration,
		until: Schema.String,
		timeZone: Schema.String,
	},
	success: SilenceDialogMessage,
	invalidates: () => [SilencesTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ reason, matchers, duration, until, timeZone }) =>
					Effect.gen(function* () {
						const nowMs = yield* Clock.currentTimeMillis
						const endsAt = yield* Effect.fromOption(
							silenceEndMs(duration, until, nowMs, timeZone),
						).pipe(Effect.mapError(() => "Pick an end time in the future"))
						return yield* createSilence({
							reason,
							matchers,
							ends_at: DateTime.formatIso(DateTime.makeUnsafe(endsAt)),
						}).pipe(Effect.mapError((failure) => failure.message))
					}).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: (silence) => SilenceDialogMessage.SucceededSave({ silence }),
							onFailure: (message) => SilenceDialogMessage.FailedSave({ message }),
						}),
					),
		),
	)
}

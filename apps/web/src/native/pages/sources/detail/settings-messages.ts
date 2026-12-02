// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Settings tab's messages, and its two saves: the source's form and its retention. */
import { Command, UiSchema } from "@effect/ui"
import {
	V2RetentionPolicy,
	V2Source,
	V2SourceRetentionUpdateParams,
	V2SourceUpdateParams,
} from "@maple/domain/http/v2"
import { RetentionSignal } from "@maple/domain/retention"
import { SourceId, SourceSignal } from "@maple/primitives"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Clock, Effect, Schema } from "effect"
import { AttributeField, ExpiryChoice, expiresAtOf } from "../../../../page/sources/kit/rules"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { SourcesListTag } from "../../../queries/sources"
import { ReadRetentionPolicy } from "../../settings/retention/RetentionTab"

export const SettingsTabMessage = UiSchema.TaggedEnum({
	ReadClock: { nowMs: Schema.Number },
	ChangedName: { value: Schema.String },
	ChangedDescription: { value: Schema.String },
	ToggledSignal: { signal: SourceSignal },
	ChangedRateLimit: { value: Schema.String },
	ChangedAttribute: { rowId: Schema.String, field: AttributeField, value: Schema.String },
	PickedMode: { rowId: Schema.String, value: Schema.String },
	ClickedRemoveAttribute: { rowId: Schema.String },
	ClickedAddAttribute: {},
	PickedExpiry: { value: Schema.String },
	/** An arrow key in a toggle group: focus moves, nothing is picked. */
	ArrowedToggle: { label: Schema.String, index: Schema.Number },
	FocusedToggle: {},
	Submitted: {},
	ClickedDiscard: {},
	CompletedSave: { saved: Schema.NullOr(V2Source), failure: Schema.NullOr(LoadFailure) },
	/** A row's select: a period, or "inherit" to follow the organization. */
	ChangedRetentionPeriod: { signal: RetentionSignal, value: Schema.String },
	ClickedRetryRetention: {},
	CompletedSaveRetention: { policy: Schema.NullOr(V2RetentionPolicy), failure: Schema.NullOr(LoadFailure) },
	/** Asks of the page, which holds the source's writes. */
	ClickedPause: {},
	ClickedResume: {},
	ClickedDelete: {},
})
export type SettingsTabMessage = typeof SettingsTabMessage.Type
const Msg = SettingsTabMessage

export const ReadSettingsClock = Command.make("sources/ReadSettingsClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => Msg.ReadClock({ nowMs })),
)

/** `sources.update`; `expiry` adds `expires_at` only when it changes the stored one. */
export class SaveSource extends Command.Service<SaveSource>()("sources/Save", {
	args: { id: SourceId, payload: V2SourceUpdateParams, expiry: Schema.NullOr(ExpiryChoice) },
	success: Msg,
	invalidates: () => [SourcesListTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id, payload, expiry }) =>
					Effect.flatMap(Clock.currentTimeMillis, (nowMs) => {
						const expiresAt = expiry === null ? undefined : expiresAtOf(expiry, nowMs)
						return client.sources.update({
							params: { id },
							payload:
								expiresAt === undefined ? payload : { ...payload, expires_at: expiresAt },
						})
					}).pipe(
						Effect.match({
							onSuccess: (saved) => Msg.CompletedSave({ saved, failure: null }),
							onFailure: (error) =>
								Msg.CompletedSave({ saved: null, failure: toLoadFailure(error) }),
						}),
					),
		),
	)
}

/** `retention.updateSource`: only the changed signals, `null` to follow the organization again. */
export class SaveSourceRetention extends Command.Service<SaveSourceRetention>()("sources/SaveRetention", {
	args: { orgId: Schema.String, id: SourceId, payload: V2SourceRetentionUpdateParams },
	success: Msg,
	writes: (success, { orgId }) =>
		success._tag === "CompletedSaveRetention" && success.policy !== null
			? [ReadRetentionPolicy.set({ orgId }, success.policy)]
			: [],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id, payload }) =>
					client.retention.updateSource({ params: { id }, payload }).pipe(
						Effect.match({
							onSuccess: (policy) => Msg.CompletedSaveRetention({ policy, failure: null }),
							onFailure: (error) =>
								Msg.CompletedSaveRetention({ policy: null, failure: toLoadFailure(error) }),
						}),
					),
		),
	)
}

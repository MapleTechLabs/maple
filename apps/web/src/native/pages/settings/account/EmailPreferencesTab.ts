// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Email preferences tab: the weekly ops and web analytics digests this user gets for the active org. */
import type { DigestSubscriptionResponse } from "@maple/domain/http"
import { Command, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { failureMessage, type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { MapleInternalApiClient } from "../../../../platform/api-clients"
import { ShowToast } from "../../../app-requests"
import * as Draft from "../shared/draft"
import {
	DigestDraft,
	DigestDraftState,
	type DigestEntry,
	DigestKind,
	DigestTag,
	type Facets,
	GetDigestSubscription,
	newDigestDraft,
	ReadDigestEntry,
	ReadDigestFacets,
	sameDigestDraft,
	UpsertFields,
	upsertDigest,
} from "./email-preferences-data"

export const ScheduleField = Schema.Literals(["dayOfWeek", "sendHour", "timezone"])
export type ScheduleField = typeof ScheduleField.Type

export const EmailPreferencesModel = Schema.Struct({
	draft: DigestDraftState,
	isTogglingOps: Schema.Boolean,
	isTogglingWeb: Schema.Boolean,
	isSaving: Schema.Boolean,
	previewing: Schema.NullOr(DigestKind),
})
export type EmailPreferencesModel = typeof EmailPreferencesModel.Type

export const EMAIL_PREFERENCES_ENTRY: EmailPreferencesModel = {
	draft: Draft.emptyDraft(),
	isTogglingOps: false,
	isTogglingWeb: false,
	isSaving: false,
	previewing: null,
}

export const EmailPreferencesMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ToggledOps: {},
	ToggledWeb: {},
	Toggled: { digest: DigestKind, isOn: Schema.Boolean },
	FailedToggle: { digest: DigestKind, error: Schema.String },
	ChangedSchedule: { field: ScheduleField, value: Schema.String },
	ChangedScope: {
		key: Schema.Literals(["namespaces", "environments"]),
		selected: Schema.Array(Schema.String),
	},
	ClickedDiscard: {},
	ClickedSave: {},
	Saved: { submitted: DigestDraft },
	FailedSave: { error: Schema.String },
	ClickedPreview: { digest: DigestKind },
	PreviewReady: { html: Schema.String },
	FailedPreview: { error: Schema.String },
})
export type EmailPreferencesMessage = typeof EmailPreferencesMessage.Type
const Msg = EmailPreferencesMessage

export class ToggleDigest extends Command.Service<ToggleDigest>()("account/ToggleDigest", {
	args: { digest: DigestKind, isOn: Schema.Boolean, enabled: Schema.Boolean, fields: UpsertFields },
	success: Msg,
	invalidates: () => [DigestTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ digest, isOn, enabled, fields }) =>
					upsertDigest(enabled, fields).pipe(
						Effect.provideService(MapleInternalApiClient, client),
						Effect.match({
							onSuccess: () => Msg.Toggled({ digest, isOn }),
							onFailure: (error) => Msg.FailedToggle({ digest, error }),
						}),
					),
		),
	)
}

export class SaveDigest extends Command.Service<SaveDigest>()("account/SaveDigest", {
	args: { enabled: Schema.Boolean, submitted: DigestDraft },
	success: Msg,
	invalidates: () => [DigestTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ enabled, submitted }) =>
					upsertDigest(enabled, {
						dayOfWeek: submitted.dayOfWeek,
						sendHour: submitted.sendHour,
						timezone: submitted.timezone,
						namespaces: submitted.namespaces,
						environments: submitted.environments,
					}).pipe(
						Effect.provideService(MapleInternalApiClient, client),
						Effect.match({
							onSuccess: () => Msg.Saved({ submitted }),
							onFailure: (error) => Msg.FailedSave({ error }),
						}),
					),
		),
	)
}

export class PreviewDigest extends Command.Service<PreviewDigest>()("account/PreviewDigest", {
	args: { digest: DigestKind },
	success: Msg,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ digest }) =>
					(digest === "ops" ? client.digest.preview() : client.digest.previewWebAnalytics()).pipe(
						Effect.match({
							onSuccess: (response) => Msg.PreviewReady({ html: response.html }),
							onFailure: (error) =>
								Msg.FailedPreview({ error: failureMessage(toLoadFailure(error)) }),
						}),
					),
		),
	)
}

export class RetryDigest extends Command.Service<RetryDigest>()("account/RetryDigest", {
	invalidates: () => [DigestTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const EmailPreferencesTabDef = Html.component({
	name: "AccountEmailPreferencesTab",
	props: Schema.Struct({ orgId: Schema.String }),
	model: EmailPreferencesModel,
	message: Msg,
	queries: {
		entry: { query: ReadDigestEntry, args: () => ({}) },
		subscription: { query: GetDigestSubscription, args: () => ({}) },
		facets: { query: ReadDigestFacets, args: ({ props }) => ({ orgId: props.orgId }) },
	},
})

export type PrefsReads = Readonly<{
	entry: AsyncResult.AsyncResult<DigestEntry>
	subscription: AsyncResult.AsyncResult<DigestSubscriptionResponse | null, LoadFailure>
	facets: AsyncResult.AsyncResult<Facets>
}>

export const entryOf = (reads: Pick<PrefsReads, "entry">): DigestEntry | null =>
	AsyncResult.isSuccess(reads.entry) ? reads.entry.value : null

const savedOf = (reads: Pick<PrefsReads, "subscription">): DigestSubscriptionResponse | null =>
	AsyncResult.isSuccess(reads.subscription) ? reads.subscription.value : null

export const isOpsEnabled = (reads: Pick<PrefsReads, "subscription">): boolean =>
	savedOf(reads)?.enabled ?? true
export const isWebEnabled = (reads: Pick<PrefsReads, "subscription">): boolean =>
	savedOf(reads)?.webAnalyticsEnabled ?? true

/** The saved schedule and scope, or the defaults in the browser's zone for someone who never saved. */
export const baselineOf = (reads: Pick<PrefsReads, "subscription" | "entry">): DigestDraft => {
	const saved = savedOf(reads)
	return saved === null
		? newDigestDraft(entryOf(reads)?.browserZone ?? null)
		: {
				dayOfWeek: saved.dayOfWeek,
				sendHour: saved.sendHour,
				timezone: saved.timezone,
				namespaces: saved.namespaces,
				environments: saved.environments,
			}
}

/** The draft as the latest read settles it: a committed save drops away once the read has it. */
export const settledDraft = (model: EmailPreferencesModel, reads: PrefsReads) =>
	Draft.settle(model.draft, baselineOf(reads), sameDigestDraft)

export const draftOf = (model: EmailPreferencesModel, reads: PrefsReads): DigestDraft =>
	Draft.draftOf(settledDraft(model, reads), baselineOf(reads))
export const isDraftDirty = (model: EmailPreferencesModel, reads: PrefsReads): boolean =>
	Draft.isDirty(model.draft, baselineOf(reads), sameDigestDraft)
export const isBusy = (model: EmailPreferencesModel): boolean =>
	model.isTogglingOps || model.isTogglingWeb || model.isSaving

/** The first write records the prefilled zone, so a toggle alone does not leave the row on UTC. */
export const firstWrite = (reads: PrefsReads): UpsertFields =>
	savedOf(reads) === null ? { timezone: baselineOf(reads).timezone } : {}

export const toastOf = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

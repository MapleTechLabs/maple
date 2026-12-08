// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Email preferences tab's update, and the component made from it. */
import * as Draft from "../shared/draft"
import {
	type DigestDraft,
	GetDigestSubscription,
	OpenDigestPreview,
	ReadDigestEntry,
	ReadDigestFacets,
	sameDigestDraft,
} from "./email-preferences-data"
import { emailPreferencesView } from "./email-preferences-view"
import {
	baselineOf,
	draftOf,
	EMAIL_PREFERENCES_ENTRY,
	EmailPreferencesTabDef,
	entryOf,
	firstWrite,
	isBusy,
	isOpsEnabled,
	isWebEnabled,
	PreviewDigest,
	RetryDigest,
	SaveDigest,
	type ScheduleField,
	ToggleDigest,
	toastOf,
} from "./EmailPreferencesTab"

type Impl = Parameters<typeof EmailPreferencesTabDef.make>[0]
type Dollar = Parameters<Extract<Impl["update"], { readonly ToggledOps: unknown }>["ToggledOps"]>[0]

const scheduleValue = (field: ScheduleField, value: string): Partial<DigestDraft> =>
	field === "timezone"
		? { timezone: value }
		: field === "dayOfWeek"
			? { dayOfWeek: Number(value) }
			: { sendHour: Number(value) }

const editDraft = ($: Dollar, patch: Partial<DigestDraft>) =>
	$.evolve({ draft: Draft.setDraft($.model.draft, { ...draftOf($.model, $.queries), ...patch }) })

const toggle = ($: Dollar, digest: "ops" | "web") => {
	if ((entryOf($.queries)?.email ?? null) === null || isBusy($.model)) return $.model
	const enabled = isOpsEnabled($.queries)
	const isOn = digest === "ops" ? !enabled : !isWebEnabled($.queries)
	const fields =
		digest === "ops" ? firstWrite($.queries) : { ...firstWrite($.queries), webAnalyticsEnabled: isOn }
	return $.evolve(digest === "ops" ? { isTogglingOps: true } : { isTogglingWeb: true }).run(
		ToggleDigest.make({ digest, isOn, enabled: digest === "ops" ? isOn : enabled, fields }),
	)
}

export const emailPreferencesTabImpl: Impl = {
	init: ($) => $.set(EMAIL_PREFERENCES_ENTRY),
	update: {
		ClickedRetry: ($) => $.run(RetryDigest.make({})),
		ToggledOps: ($) => toggle($, "ops"),
		ToggledWeb: ($) => toggle($, "web"),
		Toggled: ($, { digest, isOn }) =>
			$.evolve({ isTogglingOps: false, isTogglingWeb: false }).run(
				toastOf(
					"success",
					`${digest === "ops" ? "Weekly ops digest" : "Web analytics digest"} turned ${isOn ? "on" : "off"}`,
				),
			),
		FailedToggle: ($, { digest, error }) =>
			$.evolve({ isTogglingOps: false, isTogglingWeb: false }).run(
				toastOf(
					"error",
					`Couldn't update the ${digest === "ops" ? "weekly ops" : "web analytics"} digest`,
					error,
				),
			),
		ChangedSchedule: ($, { field, value }) => editDraft($, scheduleValue(field, value)),
		ChangedScope: ($, { key, selected }) => editDraft($, { [key]: selected }),
		ClickedDiscard: ($) => $.evolve({ draft: Draft.discard() }),
		// Save resends the pre-toggle `enabled`, which would undo a toggle in flight.
		ClickedSave: ($) => {
			if ((entryOf($.queries)?.email ?? null) === null || isBusy($.model)) return $.model
			const submitted = draftOf($.model, $.queries)
			return $.evolve({
				isSaving: true,
				draft: Draft.submit($.model.draft, baselineOf($.queries)),
			}).run(SaveDigest.make({ enabled: isOpsEnabled($.queries), submitted }))
		},
		Saved: ($, { submitted }) =>
			$.evolve({
				isSaving: false,
				draft: Draft.commit(
					$.model.draft,
					{ submitted, sent: null },
					baselineOf($.queries),
					sameDigestDraft,
				),
			}).run(toastOf("success", "Email preferences saved")),
		FailedSave: ($, { error }) =>
			$.evolve({ isSaving: false, draft: Draft.abort($.model.draft) }).run(
				toastOf("error", "Couldn't save email preferences", error),
			),
		ClickedPreview: ($, { digest }) =>
			$.model.previewing !== null
				? $.model
				: $.evolve({ previewing: digest }).run(PreviewDigest.make({ digest })),
		PreviewReady: ($, { html }) =>
			html === "" || $.model.previewing === null
				? $.evolve({ previewing: null })
				: $.evolve({ previewing: null }).run(OpenDigestPreview.make({ html })),
		FailedPreview: ($, { error }) =>
			$.evolve({ previewing: null }).run(toastOf("error", "Couldn't generate the preview", error)),
	},
	view: (h, model) => emailPreferencesView(h, { model, reads: h.queries }),
}

export const EmailPreferencesTab = EmailPreferencesTabDef.make(emailPreferencesTabImpl)

export const emailPreferencesTabLayers = [
	ReadDigestEntry.layer,
	GetDigestSubscription.layer,
	ReadDigestFacets.layer,
	ToggleDigest.layer,
	SaveDigest.layer,
	PreviewDigest.layer,
	OpenDigestPreview.layer,
	RetryDigest.layer,
] as const

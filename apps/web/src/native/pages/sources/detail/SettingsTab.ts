// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/sources/$id?tab=settings` (Effect UI): General for every source; rules for token sources,
 * pausing for integrations, deleting for both; retention beside either. One save bar sends the
 * source's PATCH and the retention PATCH, each answering on its own, with one toast between them.
 * The page keys it by the source's `updated_at`, so a saved source rebuilds the form.
 */
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as Policy from "@maple/domain/policy"
import { focusToggleGroupItem } from "@maple/views/kit/ToggleGroup"
import { Option, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { parsePeriod } from "../../../../page/kit/retention"
import * as Rules from "../../../../page/sources/kit/rules"
import { hasToken } from "../../../../page/sources/kit/shared"
import { ShowToast } from "../../../app-requests"
import { SaveBar } from "../../../kit/SaveBar"
import { SettingsSections } from "../../../kit/SettingsSection"
import { ReadRetentionPolicy, RetryRetention } from "../../settings/retention/RetentionTab"
import * as Edit from "../rules-edit"
import { changedSignals, draftOf, INHERIT, initRetentionEdit, retentionPatch } from "./retention"
import {
	ReadSettingsClock,
	SaveSource,
	SaveSourceRetention,
	SettingsTabMessage as Msg,
} from "./settings-messages"
import { formOf, isFormDirty, isFormValid, SettingsTabModel, SettingsTabProps } from "./settings-model"
import { RetentionSection } from "./view-retention"
import {
	DefaultRulesSection,
	DeleteSection,
	GeneralSection,
	IngestionSection,
	RulesSection,
} from "./view-settings"

/** What the tab asks of the page, which holds the source's writes. */
export const SettingsTabEvents = UiSchema.TaggedEnum({
	ClickedPause: {},
	ClickedResume: {},
	ClickedDelete: {},
})

export const SettingsTabDef = Html.component({
	name: "SourceSettingsTab",
	props: SettingsTabProps,
	model: SettingsTabModel,
	message: Msg,
	events: SettingsTabEvents,
	queries: {
		policy: { query: ReadRetentionPolicy, args: ({ props }) => ({ orgId: props.orgId }) },
	},
})

type Impl = Parameters<typeof SettingsTabDef.make>[0]
type Step = Parameters<Extract<Impl["update"], { readonly Submitted: unknown }>["Submitted"]>[0]

const toast = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

const policyOf = ($: Pick<Step, "queries">) =>
	AsyncResult.isSuccess($.queries.policy) ? $.queries.policy.value : null

const canManageRetention = ($: Pick<Step, "props">) => Policy.can($.props.grants, "retention:manage")

const rules = ($: Step, edit: (model: Rules.Model) => Rules.Model) => $.evolve({ rules: edit($.model.rules) })

const changedOf = ($: Step) => changedSignals($.model.retention, policyOf($), $.props.source.id)

/** The tab has something to save: the form, or a retention period. */
export const isTabDirty = (model: SettingsTabModel, changed: number) => isFormDirty(model) || changed > 0

/**
 * Basics for the default source and integrations, rules for token sources, and the retention PATCH
 * when a period changed. A save with nothing changed still sends the source, as the form always has.
 */
const save = ($: Step) => {
	const { model, props } = $
	const source = props.source
	const policy = policyOf($)
	if (model.isSaving || model.retention.isSaving || !isFormValid(model, source)) return $
	const isToken = hasToken(source)
	const outcome = Rules.rulesOutcome(model.rules)
	const description = Str.trim(model.description)
	const basics = { name: Str.trim(model.name), description: description.length > 0 ? description : null }
	const sendRetention = policy !== null && canManageRetention($) && changedOf($).length > 0
	const sendSource = isFormDirty(model) || !sendRetention
	const next = $.evolve({
		isSaving: sendSource,
		retention: {
			...model.retention,
			isSaving: sendRetention,
			savedWithSource: sendSource,
			savedAlongside: false,
		},
	})
	const withSource = sendSource
		? next.run(
				SaveSource.make({
					id: source.id,
					payload: isToken ? { ...basics, ...outcome.payload } : basics,
					expiry: isToken ? model.rules.expiry : null,
				}),
			)
		: next
	return sendRetention && policy !== null
		? withSource.run(
				SaveSourceRetention.make({
					orgId: props.orgId,
					id: source.id,
					payload: retentionPatch(model.retention, policy, source.id),
				}),
			)
		: withSource
}

/** A row's pick: "inherit" follows the organization, anything else must be a period. */
const changedPeriod = (
	$: Step,
	signal: Parameters<typeof Msg.ChangedRetentionPeriod>[0]["signal"],
	value: string,
) => {
	const policy = policyOf($)
	const retention = $.model.retention
	if (policy === null || retention.isSaving || !canManageRetention($)) return $
	const next = value === INHERIT ? Option.some(null) : parsePeriod(value)
	return Option.match(next, {
		onNone: () => $,
		onSome: (days) =>
			$.evolve({
				retention: {
					...retention,
					draft: { ...draftOf(retention, policy, $.props.source.id), [signal]: days },
				},
			}).run(ReadSettingsClock.make({})),
	})
}

export const settingsTabImpl: Impl = {
	init: ($) =>
		$.set({
			...formOf($.props.source, $.props.hasProfiling),
			retention: initRetentionEdit(),
			clockMs: null,
		}),
	update: {
		ReadClock: ($, { nowMs }) => $.evolve({ clockMs: nowMs }),
		ChangedName: ($, { value }) => $.evolve({ name: value }),
		ChangedDescription: ($, { value }) => $.evolve({ description: value }),
		ToggledSignal: ($, { signal }) => rules($, (model) => Edit.toggleSignal(model, signal)),
		ChangedRateLimit: ($, { value }) => rules($, (model) => Edit.setRateLimit(model, value)),
		ChangedAttribute: ($, { rowId, field, value }) =>
			rules($, (model) => Edit.setAttribute(model, rowId, field, value)),
		PickedMode: ($, { rowId, value }) => rules($, (model) => Edit.setMode(model, rowId, value)),
		ClickedRemoveAttribute: ($, { rowId }) => rules($, (model) => Edit.removeAttribute(model, rowId)),
		ClickedAddAttribute: ($) => rules($, Edit.addAttribute),
		PickedExpiry: ($, { value }) => rules($, (model) => Edit.setExpiry(model, value)),
		ArrowedToggle: ($, { label, index }) =>
			$.run(focusToggleGroupItem(label, index, Msg.FocusedToggle())),
		FocusedToggle: ($) => $,
		Submitted: save,
		ClickedDiscard: ($) =>
			$.model.isSaving || $.model.retention.isSaving
				? $
				: $.evolve({
						...formOf($.props.source, $.props.hasProfiling),
						retention: { ...$.model.retention, draft: null },
					}),
		ChangedRetentionPeriod: ($, { signal, value }) => changedPeriod($, signal, value),
		ClickedRetryRetention: ($) => $.run(RetryRetention.make({})),
		CompletedSaveRetention: ($, { policy, failure }) => {
			const retention = $.model.retention
			if (policy === null)
				return $.evolve({ retention: { ...retention, isSaving: false } }).run(
					toast("error", "Couldn't save retention", failure?.message ?? ""),
				)
			const saved = $.evolve({
				retention: {
					...retention,
					isSaving: false,
					draft: null,
					savedAlongside: retention.savedWithSource && $.model.isSaving,
				},
			})
			// A save that sent the source too toasts once, from the source's answer. A source that
			// already failed reset `savedWithSource`, so this save toasts on its own.
			return retention.savedWithSource ? saved : saved.run(toast("success", "Retention saved"))
		},
		CompletedSave: ($, { saved, failure }) => {
			const retention = $.model.retention
			const retentionSaved = retention.savedAlongside
			// Retention still in flight toasts its own answer once the source has failed.
			const retentionAfter =
				saved === null && retention.isSaving
					? { ...retention, savedWithSource: false, savedAlongside: false }
					: { ...retention, savedAlongside: false }
			if (saved === null)
				return $.evolve({ isSaving: false, retention: retentionAfter }).run(
					toast(
						"error",
						retentionSaved
							? "Couldn't save source. Retention was saved."
							: "Couldn't save source",
						failure?.message ?? "",
					),
				)
			// Rebuilt from the saved source, so the form is clean before the list reload lands.
			return $.evolve({ ...formOf(saved, $.props.hasProfiling), retention: retentionAfter }).run(
				toast("success", "Source saved. Changes reach the gateway within a minute."),
			)
		},
		ClickedPause: ($) => $.emit(SettingsTabEvents.ClickedPause()),
		ClickedResume: ($) => $.emit(SettingsTabEvents.ClickedResume()),
		ClickedDelete: ($) => $.emit(SettingsTabEvents.ClickedDelete()),
	},
	view: (h, model) => {
		const { props, queries } = h
		const source = props.source
		const changed = changedSignals(model.retention, policyOf(h), source.id).length
		const save = SaveBar(h, {
			isDirty: isTabDirty(model, changed),
			isPending: model.isSaving || model.retention.isSaving,
			isSaveDisabled: !isFormValid(model, source),
			onDiscard: Msg.ClickedDiscard(),
			onSave: Msg.Submitted(),
		})
		const retention = RetentionSection(h, {
			source,
			edit: model.retention,
			policy: queries.policy,
			grants: props.grants,
			clock: { nowMs: model.clockMs ?? props.nowMs, timeZone: props.timeZone },
		})
		// Token sources save the rules too; the rest save General alone. Retention saves beside either.
		const sections = hasToken(source)
			? [
					GeneralSection(h, model, source),
					RulesSection(h, model, props),
					retention,
					DeleteSection(h, source),
					...save,
				]
			: [
					GeneralSection(h, model, source),
					...(source.is_default
						? [DefaultRulesSection(h), retention]
						: [IngestionSection(h, props), retention, DeleteSection(h, source)]),
					...save,
				]
		return h.form
			.class("max-w-4xl")
			.on("submit", Msg.Submitted(), { preventDefault: true })
			.children(SettingsSections(h, sections))
	},
}

/** Its layers come from the page (`settingsTabLayers`), so a test or the lab can answer them. */
export const SettingsTab = SettingsTabDef.make(settingsTabImpl)

export const settingsTabLayers = [
	SaveSource.layer,
	SaveSourceRetention.layer,
	ReadRetentionPolicy.layer,
	RetryRetention.layer,
] as const

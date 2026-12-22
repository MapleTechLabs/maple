/**
 * The "Silence notifications" side panel (Effect UI), as `page/alerts/silence-dialog`: what it
 * covers, for how long and why. The opener keys it per opening, holds `open`, and hears `Closed`,
 * `Created` and `Failed`.
 */
import type { V2AlertSilenceMatchers } from "@maple/domain/http/v2"
import { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Combobox, inputId, type SelectionCause } from "@maple/views/kit/Combobox"
import { ComboboxChipsView } from "@maple/views/kit/ComboboxView"
import { FieldErrorText } from "@maple/views/kit/Field"
import { Panel } from "@maple/views/kit/Panel"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { SidePanelSheet } from "@maple/views/kit/Sheet"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import { splitList } from "../model/shared/matcher-fields"
import { formatSilenceTime } from "../model/shared/silences"
import { DialogHelp, DialogLabel, DialogTextField } from "../../../kit/DialogFields"
import {
	endZoneLabel,
	isFormReady,
	matchersOf,
	NO_CHIPS,
	reasonError,
	type Scope,
	scopeError,
	type ScopeField,
	type ScopeSuggestions,
	SilenceDuration,
	type SilenceForm,
	silenceEndMs,
	type TypedScope,
	untilError,
} from "./form"
import { SaveSilence, SilenceDialogEvents, SilenceDialogMessage, SilenceDialogProps } from "./messages"

const Drafts = Schema.Struct({ services: Schema.String, tags: Schema.String, environments: Schema.String })

export const SilenceDialogDef = Html.component({
	name: "SilenceDialog",
	props: SilenceDialogProps,
	model: Schema.Struct({
		/** The chips picked so far; a fixed scope ignores them. */
		chips: Schema.Struct({
			services: Schema.Array(Schema.String),
			tags: Schema.Array(Schema.String),
			environments: Schema.Array(Schema.String),
		}),
		/** What each chips input holds: Enter on it adds, never toggles a chip off. */
		drafts: Drafts,
		reason: Schema.String,
		duration: SilenceDuration,
		until: Schema.String,
		isSaving: Schema.Boolean,
		isShowingErrors: Schema.Boolean,
	}),
	message: SilenceDialogMessage,
	events: SilenceDialogEvents,
})

export type SilenceDialogModel = Parameters<Parameters<typeof SilenceDialogDef.view>[0]>[1]
type Model = SilenceDialogModel
type H = Html.H<SilenceDialogMessage>

const scopeOf = (props: SilenceDialogProps, model: Model): Scope =>
	props.scope._tag === "Fixed" ? props.scope : { _tag: "Typed", ...model.chips }

const formOf = (props: SilenceDialogProps, model: Model): SilenceForm => ({
	scope: scopeOf(props, model),
	reason: model.reason,
	duration: model.duration,
	until: model.until,
	timeZone: props.timeZone,
	nowMs: props.nowMs,
	isShowingErrors: model.isShowingErrors,
})

/** The chips for what was picked or typed: "checkout, payments" is two names, each listed once. */
const chipsOf = (names: ReadonlyArray<string>): ReadonlyArray<string> =>
	Arr.dedupe(Arr.flatMap(names, splitList))

const DURATIONS: ReadonlyArray<{ value: SilenceDuration; label: string }> = [
	{ value: "1h", label: "1 hour" },
	{ value: "4h", label: "4 hours" },
	{ value: "morning", label: "Until 09:00" },
	{ value: "custom", label: "Custom" },
]

/** "Silence for 1 hour", or the end it will stop at: "Silence until Nov 7, 18:30". */
const submitLabel = (form: SilenceForm): string =>
	form.duration === "1h"
		? "Silence for 1 hour"
		: form.duration === "4h"
			? "Silence for 4 hours"
			: Option.match(silenceEndMs(form.duration, form.until, form.nowMs, form.timeZone), {
					onNone: () => "Silence",
					// 24h, as the "Until 09:00" choice and the end's time picker read.
					onSome: (endMs) =>
						`Silence until ${formatSilenceTime(endMs, form.nowMs, form.timeZone, "h23")}`,
				})

/** What a scope fixed by a rule or an incident covers, in a sentence. */
const fixedScopeLine = (matchers: V2AlertSilenceMatchers): string => {
	const groups = [...(matchers.services ?? []), ...(matchers.environments ?? [])]
	return groups.length > 0
		? `Only the ${Arr.join(groups, ", ")} group of this rule`
		: "Every notification of this rule"
}

const SCOPE_FIELDS: ReadonlyArray<{ field: ScopeField; label: string; placeholder: string }> = [
	{ field: "services", label: "Services", placeholder: "Add a service" },
	{ field: "environments", label: "Environments", placeholder: "Add an environment" },
	{ field: "tags", label: "Tags", placeholder: "Add a tag" },
]

/**
 * Text left in a scope box without Enter. Saving would drop it and silence more than the form shows;
 * adding it as typed could differ from the suggestion Enter picks.
 */
export const unaddedError = (
	scope: SilenceDialogProps["scope"],
	drafts: Model["drafts"],
): Option.Option<string> =>
	scope._tag === "Fixed"
		? Option.none()
		: Option.map(
				Arr.findFirst(SCOPE_FIELDS, ({ field }) => Str.trim(drafts[field]) !== ""),
				({ field, label }) =>
					`${label}: press Enter to add "${Str.trim(drafts[field])}", or clear it.`,
			)

const SCOPE_HELP_ID = "silence-scope-help"
const SCOPE_ENTRY_HELP_ID = "silence-scope-entry-help"
const SCOPE_ERROR_ID = "silence-scope-error"
const NO_SUGGESTIONS: ScopeSuggestions = { services: [], environments: [], tags: [] }

/** The suggestions, then what is typed when it is none of them: a name no rule lists can still be added. */
const itemsOf = (suggested: ReadonlyArray<string>, typed: string): ReadonlyArray<string> => {
	const draft = Str.trim(typed)
	return draft === "" || Arr.contains(suggested, draft) ? suggested : [...suggested, draft]
}

const ChipsField = (
	h: H,
	props: SilenceDialogProps,
	model: Model,
	scope: TypedScope,
	{ field, label, placeholder }: (typeof SCOPE_FIELDS)[number],
) => {
	const id = `${props.id}-${field}`
	const labelId = `${id}-label`
	const items = itemsOf((props.suggestions ?? NO_SUGGESTIONS)[field], model.drafts[field])
	return VStack(h, { gap: "1.5" }).children(
		DialogLabel(h, { id: labelId, htmlFor: inputId(id) }, label),
		Combobox(h, {
			key: id,
			props: { id, mode: "multiple", items, selected: scope[field], autoHighlight: true },
			onEmit: (event) =>
				event._tag === "ChangedSelection"
					? SilenceDialogMessage.ChangedChips({
							field,
							selected: event.selected,
							cause: event.cause,
						})
					: event._tag === "ChangedInput"
						? SilenceDialogMessage.TypedChip({ field, value: event.value })
						: undefined,
			view: (combobox) =>
				h.div.children(
					ComboboxChipsView(h, combobox, {
						items,
						ariaLabelledBy: labelId,
						ariaDescribedBy: `${SCOPE_ENTRY_HELP_ID} ${SCOPE_HELP_ID}`,
						placeholder,
						isDisabled: model.isSaving,
					}),
				),
		}),
	)
}

const ScopeSection = (h: H, props: SilenceDialogProps, model: Model, form: SilenceForm) => {
	const scope = form.scope
	if (scope._tag === "Fixed")
		return [
			VStack(h, { gap: "1.5" }).children(
				DialogLabel(h, { id: "silence-covers-label" }, "Covers"),
				Panel(h, { padded: true, className: "gap-1" }).children(
					Typography(h, { size: "sm", weight: "medium" }).children(scope.label),
					Typography(h, { size: "xs", tone: "muted" }).children(fixedScopeLine(scope.matchers)),
				),
			),
		]
	const error = model.isShowingErrors
		? Option.orElse(unaddedError(props.scope, model.drafts), () => scopeError(scope))
		: Option.none()
	return [
		...Arr.map(SCOPE_FIELDS, (entry) => ChipsField(h, props, model, scope, entry)),
		VStack(h, { gap: "1.5" }).children(
			// In the flow, not in the list's popup: there it sat over the next field's label.
			DialogHelp(
				h,
				SCOPE_ENTRY_HELP_ID,
				"Type a name and press Enter to add it. Commas separate several.",
			),
			DialogHelp(
				h,
				SCOPE_HELP_ID,
				"Fill in at least one. A rule is silenced only if it matches every field you fill in.",
			),
			Option.match(error, {
				onNone: () => undefined,
				onSome: (message) =>
					FieldErrorText(h).attrs({ id: SCOPE_ERROR_ID, role: "alert" }).children(message),
			}),
		),
	]
}

const DurationSection = (h: H, model: Model, form: SilenceForm) => [
	VStack(h, { gap: "1.5" }).children(
		DialogLabel(h, { id: "silence-duration-label" }, "Duration"),
		SegmentedSelect(h, {
			ariaLabel: "Silence duration",
			options: DURATIONS,
			value: model.duration,
			onChange: (duration) => SilenceDialogMessage.ChangedDuration({ duration }),
			size: "lg",
			className: "w-fit flex-wrap",
		}),
	),
	model.duration === "custom" &&
		DialogTextField(h, {
			idPrefix: "silence",
			name: "until",
			// The viewer's own clock, named: "Ends, CET".
			label: `Ends, ${endZoneLabel(form)}`,
			value: model.until,
			placeholder: "",
			type: "datetime-local",
			onInput: (value) => SilenceDialogMessage.ChangedUntil({ value }),
			description: "Your local time. At most 30 days from now.",
			error: untilError(form),
		}),
]

/**
 * A changed selection lands on the chips. Enter (or a pick) on typed text only ever adds: a chip the
 * list showed for the typed text stays, where the combobox would toggle it off. A chip's remove
 * button always removes, whatever is typed.
 */
export const nextChips = (
	model: Pick<Model, "chips" | "drafts">,
	field: ScopeField,
	selected: ReadonlyArray<string>,
	cause: SelectionCause,
) => {
	const chips = model.chips[field]
	const query = Str.toLowerCase(Str.trim(model.drafts[field]))
	const removed = Arr.filter(chips, (chip) => !Arr.contains(selected, chip))
	const isTypedEntry =
		(cause === "Entered" || cause === "Picked") &&
		query !== "" &&
		removed.length === 1 &&
		Arr.every(removed, (chip) => Str.includes(query)(Str.toLowerCase(chip)))
	return chipsOf(isTypedEntry ? chips : selected)
}

/** What the box still shows: a pick empties it, while removing a chip leaves the typed text. */
export const nextDraft = (draft: string, cause: SelectionCause): string =>
	cause === "RemovedChip" || cause === "Cleared" ? draft : ""

/** A fresh form: nothing picked, an hour, no reason yet. */
export const SILENCE_ENTRY: SilenceDialogModel = {
	chips: { services: NO_CHIPS.services, tags: NO_CHIPS.tags, environments: NO_CHIPS.environments },
	drafts: { services: "", tags: "", environments: "" },
	reason: "",
	duration: "1h",
	until: "",
	isSaving: false,
	isShowingErrors: false,
}

/** The dialog's init, update and view; tests make it again over a seeded Model. */
export const silenceDialogImpl: Parameters<typeof SilenceDialogDef.make>[0] = {
	init: () => SILENCE_ENTRY,
	update: {
		RequestedClose: ($) => $.emit(SilenceDialogEvents.Closed()),
		ChangedReason: ($, { value }) => $.evolve({ reason: value }),
		ChangedDuration: ($, { duration }) => $.evolve({ duration }),
		ChangedUntil: ($, { value }) => $.evolve({ until: value }),
		ChangedChips: ($, { field, selected, cause }) =>
			$.evolve({
				chips: { ...$.model.chips, [field]: nextChips($.model, field, selected, cause) },
				drafts: { ...$.model.drafts, [field]: nextDraft($.model.drafts[field], cause) },
			}),
		TypedChip: ($, { field, value }) => $.evolve({ drafts: { ...$.model.drafts, [field]: value } }),
		ClickedSave: ($) => {
			if ($.model.isSaving) return $.model
			const form = formOf($.props, $.model)
			// An incomplete form stays open and names what is missing, as the other alert forms do.
			if (!isFormReady(form) || Option.isSome(unaddedError($.props.scope, $.model.drafts)))
				return $.evolve({ isShowingErrors: true })
			return $.evolve({ isSaving: true }).run(
				SaveSilence.make({
					reason: Str.trim(form.reason),
					matchers: matchersOf(form.scope),
					duration: form.duration,
					until: form.until,
					timeZone: form.timeZone,
				}),
			)
		},
		SucceededSave: ($, { silence }) =>
			$.evolve({ isSaving: false }).emit(SilenceDialogEvents.Created({ silence })),
		FailedSave: ($, { message }) =>
			$.evolve({ isSaving: false }).emit(SilenceDialogEvents.Failed({ message })),
	},
	view: (h, model) => {
		const props = h.props
		const form = formOf(props, model)
		const shownReason = model.isShowingErrors ? reasonError(model.reason) : Option.none()
		return SidePanelSheet(h, {
			id: props.id,
			open: props.open,
			onClose: SilenceDialogMessage.RequestedClose(),
			size: "compact",
			title: "Silence notifications",
			description:
				"Rules keep checking and incidents still open and resolve, but no one is paged. If an incident is still open when the silence ends, its page goes out then.",
			body: [
				VStack(h, { gap: "5" }).children(
					ScopeSection(h, props, model, form),
					DurationSection(h, model, form),
					DialogTextField(h, {
						idPrefix: "silence",
						name: "reason",
						label: "Reason",
						value: model.reason,
						placeholder: "Deploying checkout v2.3",
						onInput: (value) => SilenceDialogMessage.ChangedReason({ value }),
						error: shownReason,
					}),
				),
			],
			onSubmit: SilenceDialogMessage.ClickedSave(),
			footer: (dialog) => [
				model.isSaving
					? Button(h, { variant: "outline", isDisabled: true }, ["Cancel"])
					: dialog.close(Button(h, { variant: "outline", isDisabled: false }, ["Cancel"])),
				Button(
					h,
					// Never disabled for a missing field: pressing it says what is missing.
					{ type: "submit", isLoading: model.isSaving, isDisabled: model.isSaving },
					[submitLabel(form)],
				),
			],
		})
	},
}

export const SilenceDialogNoDeps = SilenceDialogDef.make(silenceDialogImpl)

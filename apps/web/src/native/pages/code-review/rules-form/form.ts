// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The rules form's state as a slice of its page's Model: the edits over the config it reads, what
 * was last sent, and the text fields' focus. The page performs the save (`update` returns the
 * config to write) and reports back with `completeSave`; the config itself is the page's read, so
 * a refetch shows through unless it was edited after Save.
 */
import { PrReviewCategory, PrReviewRepositoryConfig } from "@maple/domain/http"
import { UiSchema } from "@effect/ui"
import { Array as Arr, Option, Schema } from "effect"
import { ALL_CATEGORIES, configFromState, FormState, Mode, sameState, stateFromConfig } from "./state"

export const TextField = Schema.Literals([
	"instructions",
	"ignorePaths",
	"dailyLimit",
	"automaticReviewLimit",
])
export type TextField = typeof TextField.Type
export const SelectField = Schema.Literals([
	"minInlineSeverity",
	"feedbackScope",
	"reviewDrafts",
	"reviewExternalContributors",
	"mapleToolAccess",
	"blockOnContractBreaks",
	"postMergeCheck",
	"autoApprove",
])
export type SelectField = typeof SelectField.Type
export const SwitchField = Schema.Literals([
	"reviewDrafts",
	"reviewExternalContributors",
	"mapleToolAccess",
	"blockOnContractBreaks",
	"postMergeCheck",
	"autoApprove",
])
export type SwitchField = typeof SwitchField.Type

export const RulesFormModel = Schema.Struct({
	id: Schema.String,
	mode: Mode,
	/** The edits, and the config they were made over; null shows the config as read. */
	edited: Schema.NullOr(FormState),
	basis: Schema.NullOr(PrReviewRepositoryConfig),
	/** What was last sent, so a refetch landing after the save keeps any edit made since. */
	submitted: Schema.NullOr(FormState),
	error: Schema.NullOr(Schema.String),
	isSaving: Schema.Boolean,
	/** Field state the text controls mirror (`data-focused`, `data-touched`). */
	focused: Schema.NullOr(TextField),
	touched: Schema.Array(TextField),
})
export type RulesFormModel = typeof RulesFormModel.Type

export const RulesFormMessage = UiSchema.TaggedEnum({
	ChangedText: { field: TextField, value: Schema.String },
	FocusedText: { field: TextField },
	BlurredText: { field: TextField },
	ToggledCategory: { category: PrReviewCategory },
	ToggledInheritCategories: {},
	ToggledSwitch: { field: SwitchField },
	PickedSelect: { field: SelectField, value: Schema.String },
	ClickedReset: {},
	ClickedSave: {},
})
export type RulesFormMessage = typeof RulesFormMessage.Type

export const initRulesForm = (id: string, mode: Mode): RulesFormModel => ({
	id,
	mode,
	edited: null,
	basis: null,
	submitted: null,
	error: null,
	isSaving: false,
	focused: null,
	touched: [],
})

/** What the form shows and saves over `config`: the config as read, the edits over it. */
export type RulesFormView = Readonly<{
	model: RulesFormModel
	config: PrReviewRepositoryConfig
	/** The organization's rules, named in a repository form's "Organization default" options. */
	inherited: PrReviewRepositoryConfig | null
	state: FormState
	saved: FormState
}>

/** A refetched config replaces the edits unless they were made after Save. */
export const viewOf = (
	model: RulesFormModel,
	config: PrReviewRepositoryConfig,
	inherited: PrReviewRepositoryConfig | null,
): RulesFormView => {
	const saved = stateFromConfig(model.mode, config)
	const isRefetched = model.basis !== null && model.basis !== config
	const isSuperseded =
		isRefetched &&
		(model.submitted === null || (model.edited !== null && sameState(model.edited, model.submitted)))
	const state = model.edited === null || isSuperseded ? saved : model.edited
	return { model, config, inherited, state, saved }
}

/** The page's save answered: `None` saved, `Some` is the message to show. */
export const completeSave = (model: RulesFormModel, failure: Option.Option<string>): RulesFormModel => ({
	...model,
	isSaving: false,
	error: Option.getOrNull(failure),
})

export const parentCategories = (form: RulesFormView) => form.inherited?.categories ?? ALL_CATEGORIES

/** The form after `message`, and the config to write when it was Save. */
export type RulesFormStep = Readonly<{ model: RulesFormModel; save: PrReviewRepositoryConfig | null }>

const edit = (form: RulesFormView, patch: Partial<FormState>): RulesFormStep => ({
	model: { ...form.model, edited: { ...form.state, ...patch }, basis: form.config, error: null },
	save: null,
})

const same = (model: RulesFormModel): RulesFormStep => ({ model, save: null })

export const updateRulesForm = (form: RulesFormView, message: RulesFormMessage): RulesFormStep => {
	const { model } = form
	return RulesFormMessage.match(message, {
		ChangedText: ({ field, value }) => edit(form, { [field]: value }),
		FocusedText: ({ field }) => same({ ...model, focused: field }),
		BlurredText: ({ field }) =>
			same({
				...model,
				focused: model.focused === field ? null : model.focused,
				touched: model.touched.includes(field) ? model.touched : [...model.touched, field],
			}),
		ToggledCategory: ({ category }) => {
			const current = form.state.categories ?? parentCategories(form)
			return edit(form, {
				categories: current.includes(category)
					? Arr.filter(current, (value) => value !== category)
					: [...current, category],
			})
		},
		ToggledInheritCategories: () =>
			edit(form, { categories: form.state.categories === null ? parentCategories(form) : null }),
		ToggledSwitch: ({ field }) => edit(form, { [field]: form.state[field] === "on" ? "off" : "on" }),
		PickedSelect: ({ field, value }) => edit(form, { [field]: value }),
		ClickedReset: () => same({ ...model, edited: null, basis: null, error: null }),
		ClickedSave: () =>
			model.isSaving
				? same(model)
				: {
						model: {
							...model,
							edited: form.state,
							basis: form.config,
							isSaving: true,
							submitted: form.state,
							error: null,
						},
						save: configFromState(model.mode, form.state),
					},
	})
}

/**
 * The billing details dialog: company name and address save together, tax IDs one by one as they
 * are added or removed. Mounted afresh on each "Edit", so the form starts from the profile on file.
 */
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { defaultTaxIdTypeFor, isTaxIdType, taxIdExampleFor, taxIdLabel } from "@maple/domain/billing-tax-ids"
import {
	AddBillingTaxIdRequest,
	BillingAddress,
	BillingProfile,
	BillingTaxId,
	UpdateBillingProfileRequest,
} from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { Combobox } from "@maple/views/kit/Combobox"
import { ComboboxView } from "@maple/views/kit/ComboboxView"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { Badge } from "@maple/views/kit/Display"
import {
	Field,
	FieldError,
	type FieldIds,
	FieldInput,
	FieldLabel,
	type FieldState,
} from "@maple/views/kit/Field"
import { FormDialog } from "@maple/views/kit/FormDialog"
import { Grid } from "@maple/views/kit/Grid"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Input } from "@maple/views/kit/Input"
import { DividedList } from "@maple/views/kit/Rule"
import { Select, SelectView } from "@maple/views/kit/Select"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Effect, Option, Predicate, Record as Rec, Schema, String as Str } from "effect"
import { fieldOrNull, verificationBadge } from "./billing-profile"
import { countryName } from "./countries"
import { COUNTRY_CODES, COUNTRY_NAMES, TYPE_OPTIONS } from "./details-options"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import { toast } from "../../../app-requests"
import { BillingProfileTag } from "../../../queries/settings-billing"

export const AddressField = Schema.Literals(["name", "line1", "line2", "city", "state", "postalCode"])
export type AddressField = typeof AddressField.Type

export const DetailsDialogProps = Schema.Struct({ profile: BillingProfile, open: Schema.Boolean })
export type DetailsDialogProps = typeof DetailsDialogProps.Type

export const DetailsDialogModel = Schema.Struct({
	name: Schema.String,
	line1: Schema.String,
	line2: Schema.String,
	city: Schema.String,
	state: Schema.String,
	postalCode: Schema.String,
	/** ISO-3166 alpha-2, `null` for none. */
	country: Schema.NullOr(Schema.String),
	isSaving: Schema.Boolean,
	taxType: Schema.String,
	taxValue: Schema.String,
	isMissingTaxValue: Schema.Boolean,
	isAddingTax: Schema.Boolean,
	/** Saved with a tax ID still typed: the dialog closes once that ID is added too. */
	isClosingAfterTax: Schema.Boolean,
	removingTax: Schema.NullOr(BillingTaxId),
	isRemoveOpen: Schema.Boolean,
	removingTaxIds: Schema.Array(Schema.String),
})
export type DetailsDialogModel = typeof DetailsDialogModel.Type

/** What the removal toast names. */
const TaxIdRef = Schema.Struct({ id: Schema.String, type: Schema.String, value: Schema.String })

const failed = { error: Schema.String }

export const DetailsDialogMessage = UiSchema.TaggedEnum({
	ClosedDialog: {},
	ChangedField: { field: AddressField, value: Schema.String },
	PickedCountry: { value: Schema.String },
	SubmittedDetails: {},
	SavedDetails: {},
	FailedSave: failed,
	PickedTaxType: { value: Schema.String },
	ChangedTaxValue: { value: Schema.String },
	PressedTaxKey: { key: Schema.String },
	ClickedAddTax: {},
	AddedTax: {},
	FailedAddTax: failed,
	ClickedRemoveTax: { taxId: BillingTaxId },
	ClosedRemove: {},
	ClickedConfirmRemoveTax: {},
	RemovedTax: { taxId: TaxIdRef },
	FailedRemoveTax: { taxId: TaxIdRef, error: Schema.String },
})
export type DetailsDialogMessage = typeof DetailsDialogMessage.Type
const Msg = DetailsDialogMessage

export const DetailsDialogEvents = UiSchema.TaggedEnum({ Closed: {} })

/** The form as "Edit" opens it: the profile on file. */
export const detailsFrom = (profile: BillingProfile): DetailsDialogModel => {
	const address = profile.address
	const rawCountry = address?.country
	return {
		name: profile.name ?? "",
		line1: address?.line1 ?? "",
		line2: address?.line2 ?? "",
		city: address?.city ?? "",
		state: address?.state ?? "",
		postalCode: address?.postalCode ?? "",
		country: Predicate.isNotNullish(rawCountry) ? Str.toUpperCase(rawCountry) : null,
		isSaving: false,
		taxType: defaultTaxIdTypeFor(address?.country) ?? "eu_vat",
		taxValue: "",
		isMissingTaxValue: false,
		isAddingTax: false,
		isClosingAfterTax: false,
		removingTax: null,
		isRemoveOpen: false,
		removingTaxIds: [],
	}
}

const errorText = (error: unknown) => toLoadFailure(error).message

/** The profile changes: the tab's details read goes again on every exit. */
const PROFILE = { invalidates: () => [BillingProfileTag] }

export class SaveBillingDetails extends Command.Service<SaveBillingDetails>()("billing/SaveDetails", {
	args: { payload: UpdateBillingProfileRequest },
	success: Msg,
	...PROFILE,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ payload }) =>
					client.billing.updateBillingProfile({ payload }).pipe(
						Effect.match({
							onSuccess: () => Msg.SavedDetails(),
							onFailure: (error) => Msg.FailedSave({ error: errorText(error) }),
						}),
					),
		),
	)
}

export class AddBillingTaxId extends Command.Service<AddBillingTaxId>()("billing/AddTaxId", {
	args: { payload: AddBillingTaxIdRequest },
	success: Msg,
	...PROFILE,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ payload }) =>
					client.billing.addBillingTaxId({ payload }).pipe(
						Effect.match({
							onSuccess: () => Msg.AddedTax(),
							onFailure: (error) => Msg.FailedAddTax({ error: errorText(error) }),
						}),
					),
		),
	)
}

export class RemoveBillingTaxId extends Command.Service<RemoveBillingTaxId>()("billing/RemoveTaxId", {
	args: { taxId: TaxIdRef },
	success: Msg,
	...PROFILE,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ taxId }) =>
					client.billing.removeBillingTaxId({ params: { taxIdId: taxId.id } }).pipe(
						Effect.match({
							onSuccess: () => Msg.RemovedTax({ taxId }),
							onFailure: (error) => Msg.FailedRemoveTax({ taxId, error: errorText(error) }),
						}),
					),
		),
	)
}

const codeOfName = (name: string): string | null => {
	const index = COUNTRY_NAMES.indexOf(name)
	return index === -1 ? null : (COUNTRY_CODES[index] ?? null)
}

export const DetailsDialogDef = Html.component({
	name: "BillingDetailsDialog",
	props: DetailsDialogProps,
	model: DetailsDialogModel,
	message: DetailsDialogMessage,
	events: DetailsDialogEvents,
})

type Impl = Parameters<typeof DetailsDialogDef.make>[0]
type Step = Parameters<Extract<Impl["update"], { readonly ClickedAddTax: unknown }>["ClickedAddTax"]>[0]

const addTax = ($: Step) => {
	const value = Str.trim($.model.taxValue)
	const type = $.model.taxType
	if ($.model.isAddingTax || !isTaxIdType(type)) return $.model
	if (value.length === 0) return $.evolve({ isMissingTaxValue: true })
	return $.evolve({ isAddingTax: true }).run(
		AddBillingTaxId.make({ payload: new AddBillingTaxIdRequest({ type, value }) }),
	)
}

const update: Impl["update"] = {
	ClosedDialog: ($) => ($.model.isSaving ? $.model : $.emit(DetailsDialogEvents.Closed())),
	ChangedField: ($, { field, value }) => $.evolve({ [field]: value }),
	PickedCountry: ($, { value }) => $.evolve({ country: codeOfName(value) }),
	SubmittedDetails: ($) => {
		const model = $.model
		if (model.isSaving) return model
		const fields = {
			line1: fieldOrNull(model.line1),
			line2: fieldOrNull(model.line2),
			city: fieldOrNull(model.city),
			state: fieldOrNull(model.state),
			postalCode: fieldOrNull(model.postalCode),
			country: model.country,
		}
		const anyAddress = Arr.some(Rec.values(fields), (value) => value !== null)
		// All-empty clears the address; otherwise every line is sent so a removed one is cleared.
		const payload = new UpdateBillingProfileRequest({
			name: fieldOrNull(model.name),
			address: anyAddress ? new BillingAddress(fields) : null,
		})
		return $.evolve({ isSaving: true }).run(SaveBillingDetails.make({ payload }))
	},
	SavedDetails: ($) => {
		const saved = toast("success", "Billing details saved")
		const { isAddingTax, taxType } = $.model
		const value = Str.trim($.model.taxValue)
		if (value.length === 0 || !isTaxIdType(taxType))
			return $.evolve({ isSaving: false }).emit(DetailsDialogEvents.Closed()).run(saved)
		// An ID typed but not added yet is part of what Save was pressed for.
		const next = $.evolve({ isSaving: false, isAddingTax: true, isClosingAfterTax: true })
		return isAddingTax
			? next.run(saved)
			: next.run(
					saved,
					AddBillingTaxId.make({ payload: new AddBillingTaxIdRequest({ type: taxType, value }) }),
				)
	},
	FailedSave: ($, { error }) =>
		$.evolve({ isSaving: false }).run(toast("error", "Couldn't save billing details", error)),
	PickedTaxType: ($, { value }) => $.evolve({ taxType: value }),
	ChangedTaxValue: ($, { value }) => $.evolve({ taxValue: value, isMissingTaxValue: false }),
	// Inside the details form, Enter adds the ID instead of submitting the form.
	PressedTaxKey: ($, { key }) => (key === "Enter" ? addTax($) : $.model),
	ClickedAddTax: ($) => addTax($),
	AddedTax: ($) => {
		const added = toast("success", "Tax ID added. Stripe is verifying it.")
		const next = $.evolve({ isAddingTax: false, isClosingAfterTax: false, taxValue: "" })
		return $.model.isClosingAfterTax
			? next.emit(DetailsDialogEvents.Closed()).run(added)
			: next.run(added)
	},
	FailedAddTax: ($, { error }) =>
		$.evolve({ isAddingTax: false, isClosingAfterTax: false }).run(
			toast("error", "Couldn't add the tax ID", error),
		),
	ClickedRemoveTax: ($, { taxId }) => $.evolve({ removingTax: taxId, isRemoveOpen: true }),
	ClosedRemove: ($) => $.evolve({ isRemoveOpen: false, removingTax: null }),
	ClickedConfirmRemoveTax: ($) =>
		Option.match(Option.fromNullishOr($.model.removingTax), {
			onNone: () => $.model,
			onSome: (taxId) =>
				$.evolve({
					removingTaxIds: [...$.model.removingTaxIds, taxId.id],
					isRemoveOpen: false,
					removingTax: null,
				}).run(
					RemoveBillingTaxId.make({
						taxId: { id: taxId.id, type: taxId.type, value: taxId.value },
					}),
				),
		}),
	RemovedTax: ($, { taxId }) =>
		$.evolve({ removingTaxIds: Arr.filter($.model.removingTaxIds, (id) => id !== taxId.id) }).run(
			toast("success", `Removed ${taxIdLabel(taxId.type)} ${taxId.value}`),
		),
	FailedRemoveTax: ($, { taxId, error }) =>
		$.evolve({ removingTaxIds: Arr.filter($.model.removingTaxIds, (id) => id !== taxId.id) }).run(
			toast("error", "Couldn't remove the tax ID", error),
		),
}

type H = Html.H<DetailsDialogMessage>

const fieldIds = (id: string): FieldIds => ({ control: id, label: `${id}-label`, error: `${id}-error` })

const stateFor = (value: string, isInvalid = false): FieldState => ({
	isInvalid,
	isDirty: false,
	isFilled: value.length > 0,
	isFocused: false,
	isTouched: false,
})

const IDLE: FieldState = stateFor("")

/** A tax ID as it prints: value, type and Stripe's verification badge. */
export const TaxIdValue = <M>(h: Html.H<M>, taxId: BillingTaxId) => {
	const verification = verificationBadge(taxId.verificationStatus)
	return HStack(h, { gap: "3", shrink: true, as: "span" }).children(
		Typography(h, { mono: true }).children(taxId.value),
		Typography(h, { tone: "muted", truncate: true }).children(taxIdLabel(taxId.type)),
		verification !== null &&
			Badge(h, { size: "sm", variant: verification.variant }).children(verification.label),
	)
}

type TextFieldOptions = Readonly<{
	id: string
	label: string
	value: string
	field: AddressField
	placeholder?: string
	autoComplete?: string
	maxLength?: string
	after?: ReturnType<typeof Input<DetailsDialogMessage>>
}>

/** As `page/settings/account/fields`' `textField`: a label over an input. */
const TextField = (h: H, options: TextFieldOptions) => {
	const state = stateFor(options.value)
	const ids = fieldIds(options.id)
	return Field(h, { state }).children(
		FieldLabel(h, { ids, state }).children(options.label),
		FieldInput(h, { ids, state })
			.attrs({
				autocomplete: options.autoComplete,
				placeholder: options.placeholder,
				maxlength: options.maxLength,
			})
			.value(options.value)
			.on("input", ({ value }) => Msg.ChangedField({ field: options.field, value })),
		options.after,
	)
}

const CountryField = (h: H, model: DetailsDialogModel) => {
	const state = stateFor(model.country ?? "")
	return Field(h, { state }).children(
		FieldLabel(h, {
			ids: {
				control: "billing-country-input",
				label: "billing-country-label",
				error: "billing-country-error",
			},
			state,
		}).children("Country"),
		Combobox(h, {
			key: "billing-country",
			props: {
				id: "billing-country",
				mode: "single",
				items: COUNTRY_NAMES,
				selected: model.country === null ? [] : [countryName(model.country)],
			},
			onEmit: (event) =>
				event._tag === "ChangedValue" ? Msg.PickedCountry({ value: event.value }) : undefined,
			view: (combobox) => {
				const { field, rest } = ComboboxView(h, combobox, {
					items: COUNTRY_NAMES,
					placeholder: "Search countries…",
					emptyText: "No countries match",
					className: "h-8 w-full",
				})
				return h.div.class("contents").children(field, rest)
			},
		}),
	)
}

const TAX_TYPE_ENTRIES = Arr.map(TYPE_OPTIONS, (item) => ({ _tag: "Item" as const, item }))

const AddTaxRow = (h: H, model: DetailsDialogModel, profile: BillingProfile) => {
	const state = stateFor(model.taxValue, model.isMissingTaxValue)
	return Field(h, { state, className: "gap-1.5" }).children(
		HStack(h, { gap: "2", wrap: true }).children(
			Select(h, {
				key: "billing-tax-type",
				props: { id: "billing-tax-type", value: model.taxType, entries: TAX_TYPE_ENTRIES },
				onEmit: { ChangedValue: ({ value }) => Msg.PickedTaxType({ value }) },
				view: (select) =>
					h.div.class("contents").children(
						SelectView(h, select, {
							entries: TAX_TYPE_ENTRIES,
							ariaLabel: "Tax ID type",
							size: "sm",
							className: "w-48",
						}),
					),
			}),
			Input(h, { id: "billing-tax-value", className: "min-w-0 flex-1 font-mono" })
				.attrs({
					"aria-label": "Tax ID",
					placeholder: taxIdExampleFor(model.taxType, profile.address?.country),
				})
				.value(model.taxValue)
				.on("input", ({ value }) => Msg.ChangedTaxValue({ value }))
				.on("keydown", ({ key }) => (key === "Enter" ? Msg.PressedTaxKey({ key }) : undefined), {
					preventDefault: true,
				}),
			Button(h, { size: "sm", variant: "outline", isLoading: model.isAddingTax }, ["Add"]).on(
				"click",
				Msg.ClickedAddTax(),
			),
		),
		model.isMissingTaxValue &&
			FieldError(h, { ids: fieldIds("billing-tax-value"), state }).children("Enter the tax ID first."),
	)
}

/** Tax IDs save as they are added or removed, each its own Stripe object. */
const TaxIdsEditor = (h: H, model: DetailsDialogModel, profile: BillingProfile) =>
	Field(h, { state: IDLE, className: "gap-2" }).children(
		FieldLabel(h, { ids: fieldIds("billing-tax-ids"), state: IDLE }).children("Tax IDs"),
		...(!profile.linked
			? [
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						"Available once your organization has a plan.",
					),
				]
			: [
					profile.taxIds.length > 0 &&
						DividedList(h, { as: "ul", bordered: false, className: "text-sm" }).children(
							Arr.map(profile.taxIds, (taxId) =>
								HStack(h, { gap: "3", align: "center", as: "li", className: "py-1.5" })
									.key(taxId.id)
									.children(
										TaxIdValue(h, taxId),
										IconButton(
											h,
											{
												size: "icon-xs",
												label: `Remove ${taxIdLabel(taxId.type)} ${taxId.value}`,
												variant: "ghost-muted",
												className: "ml-auto",
												isDisabled: model.removingTaxIds.includes(taxId.id),
											},
											[Icon(h, "XmarkIcon")],
										).on("click", Msg.ClickedRemoveTax({ taxId })),
									),
							),
						),
					AddTaxRow(h, model, profile),
					Typography(h, { size: "2xs", tone: "muted", as: "p", className: "leading-4" }).children(
						"Tax IDs save as you add or remove them. EU, UK and Australian numbers are checked against the official registry; the ID is printed on invoices either way.",
					),
				]),
		ConfirmDialog(h, {
			id: "billing-tax-remove",
			open: model.isRemoveOpen,
			onClose: Msg.ClosedRemove(),
			title: "Remove tax ID?",
			...(model.removingTax !== null && {
				description: `${taxIdLabel(model.removingTax.type)} ${model.removingTax.value} will no longer print on invoices.`,
			}),
			confirmLabel: "Remove tax ID",
			onConfirm: Msg.ClickedConfirmRemoveTax(),
		}),
	)

const view: Impl["view"] = (h, model) => {
	const profile = h.props.profile
	return FormDialog(h, {
		id: "billing-details",
		open: h.props.open,
		onClose: Msg.ClosedDialog(),
		className: "max-w-[480px]",
		title: "Billing details",
		onSubmit: Msg.SubmittedDetails(),
		submitLabel: "Save details",
		isPending: model.isSaving || model.isClosingAfterTax,
		fields: [
			TextField(h, {
				id: "billing-name",
				label: "Company name",
				value: model.name,
				field: "name",
				placeholder: "Legal entity as it should appear on invoices",
				autoComplete: "organization",
				maxLength: "150",
			}),
			TextField(h, {
				id: "billing-line1",
				label: "Address",
				value: model.line1,
				field: "line1",
				placeholder: "Street and number",
				autoComplete: "address-line1",
				after: Input(h, { id: "billing-line2" })
					.attrs({
						"aria-label": "Address line 2",
						placeholder: "Suite, floor, c/o (optional)",
						autocomplete: "address-line2",
					})
					.value(model.line2)
					.on("input", ({ value }) => Msg.ChangedField({ field: "line2", value })),
			}),
			h.div.class("grid grid-cols-[1fr_2fr] gap-2").children(
				TextField(h, {
					id: "billing-postal",
					label: "Postal code",
					value: model.postalCode,
					field: "postalCode",
					autoComplete: "postal-code",
				}),
				TextField(h, {
					id: "billing-city",
					label: "City",
					value: model.city,
					field: "city",
					autoComplete: "address-level2",
				}),
			),
			Grid(h, { cols: 2, gap: "2" }).children(
				TextField(h, {
					id: "billing-state",
					label: "State / region",
					value: model.state,
					field: "state",
					placeholder: "Optional",
					autoComplete: "address-level1",
				}),
				CountryField(h, model),
			),
			Typography(h, { size: "2xs", tone: "muted", as: "p", className: "leading-4" }).children(
				"Name and address are stored on your Stripe customer and printed on every invoice from the next one on.",
			),
			TaxIdsEditor(h, model, profile),
		],
	})
}

/** The dialog entered with `seed` over the profile's form, for tests and labs. */
export const makeDetailsDialog = (seed: Partial<DetailsDialogModel> = {}) =>
	DetailsDialogDef.make({ init: ($) => $.set({ ...detailsFrom($.props.profile), ...seed }), update, view })

export const DetailsDialog = makeDetailsDialog()

export const detailsDialogLayers = [
	SaveBillingDetails.layer,
	AddBillingTaxId.layer,
	RemoveBillingTaxId.layer,
] as const

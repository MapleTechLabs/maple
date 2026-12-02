// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The scrape-target edit dialog (with its auth type select) and the delete confirmation, as
 * `page/integrations/view-prometheus-form`. The card owns `open` and the pending states.
 */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { HStack } from "@maple/views/kit/Stack"
import type { V2ScrapeTarget } from "@maple/domain/http/v2"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { Dialog } from "@maple/views/kit/Dialog"
import {
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogPanel,
	DialogPortal,
	DialogTitle,
} from "@maple/views/kit/DialogView"
import * as Field from "@maple/views/kit/Field"
import { FormDialogForm } from "@maple/views/kit/FormDialog"
import { Select, SelectView } from "@maple/views/kit/Select"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option } from "effect"
import type { PrometheusCardProps } from "./prometheus"
import {
	type FormFieldName,
	isFormValid,
	parsedInterval,
	PrometheusCardMessage as Msg,
	type PrometheusCardModel,
} from "./prometheus-model"

type H = Html.H<Msg>

const FORM_ID = "scrape-target-form"
const AUTH_ID = "scrape-auth-type"

const AUTH_ENTRIES = [
	{ _tag: "Item", item: { value: "none", label: "None" } },
	{ _tag: "Item", item: { value: "bearer", label: "Bearer token" } },
	{ _tag: "Item", item: { value: "basic", label: "Basic auth" } },
] as const

const idsOf = (control: string, hasDescription = false): Field.FieldIds => ({
	control,
	label: `${control}-label`,
	error: `${control}-error`,
	...(hasDescription && { description: `${control}-description` }),
})

type TextFieldOptions = Readonly<{
	field: FormFieldName
	id: string
	label: string
	placeholder: string
	type?: "password" | "number"
	description?: string | undefined
	error?: string | undefined
	min?: string
	max?: string
	/** At the label's end: a "Where to find this" link. */
	aside?: View.Content<Msg> | undefined
}>

/** One text field of the target form, bound to its form slot. */
export const textField = (h: H, model: PrometheusCardModel, options: TextFieldOptions) => {
	const fieldModel = model.form[options.field]
	const state = Field.stateOf(fieldModel, options.error !== undefined)
	const ids = idsOf(options.id, options.description !== undefined)
	const { field } = options
	const label = Field.FieldLabel(h, { ids, state }).children(options.label)
	return Field.Field(h, { state }).children(
		options.aside === undefined
			? label
			: HStack(h, { gap: "2", justify: "between" }).children(label, options.aside),
		Field.FieldInput(h, { ids, state })
			.attrs({
				type: options.type,
				placeholder: options.placeholder,
				min: options.min,
				max: options.max,
			})
			.value(fieldModel.value)
			.on("input", ({ value }) => Msg.ChangedField({ field, value }))
			.on("focus", Msg.FocusedField({ field }))
			.on("blur", Msg.BlurredField({ field })),
		options.description !== undefined &&
			Field.FieldDescription(h, { ids, state }).children(options.description),
		options.error !== undefined &&
			Field.FieldError(h, { ids, state }).attr("role", "alert").children(options.error),
	)
}

/** "Leave blank to keep existing" while the edited target already holds this kind of credential. */
const keepPlaceholder = (
	model: PrometheusCardModel,
	targets: ReadonlyArray<V2ScrapeTarget>,
	authType: "bearer" | "basic",
	fallback: string,
): string =>
	Option.exists(
		Arr.findFirst(targets, (target) => target.id === model.editingId),
		(target) => target.has_credentials && target.auth_type === authType,
	)
		? "Leave blank to keep existing"
		: fallback

/** The auth type select; picking one clears every credential field. */
export const authField = (h: H, model: PrometheusCardModel) => {
	const ids = idsOf(AUTH_ID)
	const state = Field.stateOf(Field.init(), false)
	return Field.Field(h, { state }).children(
		Field.FieldLabel(h, { ids, state }).children("Authentication"),
		Select(h, {
			key: AUTH_ID,
			props: { id: AUTH_ID, value: model.form.authType, entries: AUTH_ENTRIES },
			onEmit: { ChangedValue: ({ value }) => Msg.PickedAuthType({ value }) },
			view: (select) =>
				h.div.class("contents").children(
					SelectView(h, select, {
						entries: AUTH_ENTRIES,
						ariaLabel: "Authentication",
						className: "w-full",
					}),
				),
		}),
	)
}

/** The bearer token or basic auth fields the picked auth type asks for. */
export const credentialFields = (
	h: H,
	model: PrometheusCardModel,
	targets: ReadonlyArray<V2ScrapeTarget>,
) => [
	model.form.authType === "bearer" &&
		textField(h, model, {
			field: "token",
			id: "scrape-auth-token",
			label: "Bearer token",
			type: "password",
			placeholder: keepPlaceholder(model, targets, "bearer", "Enter bearer token"),
		}),
	...(model.form.authType === "basic"
		? [
				textField(h, model, {
					field: "username",
					id: "scrape-auth-username",
					label: "Username",
					placeholder: keepPlaceholder(model, targets, "basic", "Enter username"),
				}),
				textField(h, model, {
					field: "password",
					id: "scrape-auth-password",
					label: "Password",
					type: "password",
					placeholder: keepPlaceholder(model, targets, "basic", "Enter password"),
				}),
			]
		: []),
]

const formFields = (h: H, model: PrometheusCardModel, targets: ReadonlyArray<V2ScrapeTarget>) => [
	textField(h, model, {
		field: "name",
		id: "scrape-name",
		label: "Name",
		placeholder: "e.g. Node Exporter",
	}),
	textField(h, model, {
		field: "serviceName",
		id: "scrape-service-name",
		label: "Service name",
		placeholder: "e.g. my-api-server",
		description: "Metrics will appear under this service name. Defaults to the target name if empty.",
	}),
	textField(h, model, {
		field: "url",
		id: "scrape-url",
		label: "URL",
		placeholder: "e.g. https://myapp.com:9090/metrics",
	}),
	textField(h, model, {
		field: "interval",
		id: "scrape-interval",
		label: "Scrape interval (seconds)",
		placeholder: "",
		type: "number",
		min: "5",
		max: "300",
		error:
			parsedInterval(model.form) === null
				? "Scrape interval must be an integer from 5 to 300 seconds."
				: undefined,
	}),
	authField(h, model),
	...credentialFields(h, model, targets),
]

const formDialog = (h: H, model: PrometheusCardModel, targets: ReadonlyArray<V2ScrapeTarget>) => {
	const isEditing = model.editingId !== null
	const isPending = model.isSaving
	return Dialog(h, {
		key: FORM_ID,
		props: { id: FORM_ID, kind: "dialog", open: model.isFormOpen, hasTrigger: false },
		onEmit: (event) => (event._tag === "RequestedClose" ? Msg.ClosedForm() : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, { hasDescription: true })?.children(
				FormDialogForm(h, Msg.SubmittedTargetForm()).children(
					DialogHeader(h, "dialog").children(
						DialogTitle(h, "dialog", FORM_ID).children(
							isEditing ? "Edit scrape target" : "Add scrape target",
						),
						DialogDescription(h, "dialog", FORM_ID).children(
							isEditing
								? "Update the scrape target configuration."
								: "Enter the URL of a Prometheus exporter endpoint. Maple will periodically scrape this endpoint for metrics.",
						),
					),
					DialogPanel(h, "dialog", FORM_ID, { className: "space-y-4" }).children(
						formFields(h, model, targets),
					),
					DialogFooter(h, "dialog").children(
						((cancel) => (isPending ? cancel : dialog.close(cancel)))(
							Button(h, { variant: "outline", isDisabled: isPending, slot: "dialog-close" }, [
								"Cancel",
							]),
						),
						Button(
							h,
							{
								type: "submit",
								isLoading: isPending,
								isDisabled: isPending || !isFormValid(model.form),
							},
							[isEditing ? "Save changes" : "Add target"],
						),
					),
				),
			) ?? h.text(""),
	})
}

const deleteDialog = (h: H, model: PrometheusCardModel, targets: ReadonlyArray<V2ScrapeTarget>) => {
	const name = Option.getOrElse(
		Option.map(
			Arr.findFirst(targets, (target) => target.id === model.deleteId),
			(target) => target.name,
		),
		() => "",
	)
	return ConfirmDialog(h, {
		id: "scrape-target-delete",
		open: model.isDeleteOpen,
		onClose: Msg.ClosedDelete(),
		title: "Delete scrape target?",
		description: [
			"Maple stops scraping ",
			Typography(h, { tone: "foreground", weight: "medium" }).children(name),
			" and removes it from Sources. This cannot be undone.",
		],
		confirmLabel: "Delete scrape target",
		isPending: model.isDeleting,
		onConfirm: Msg.ConfirmedTargetDelete(),
	})
}

/** Both dialogs, as siblings after the section. */
export const targetDialogs = (
	h: H,
	_props: PrometheusCardProps,
	model: PrometheusCardModel,
	targets: ReadonlyArray<V2ScrapeTarget>,
) => [formDialog(h, model, targets), deleteDialog(h, model, targets)]

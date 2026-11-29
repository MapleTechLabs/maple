import type { CostLinkMatch } from "@maple/domain/cost"
import * as Autocomplete from "@maple/views/ui/autocomplete"
import { button } from "@maple/views/ui/button"
import {
	field,
	fieldDescription,
	fieldError,
	type FieldIds,
	fieldLabel,
	type FieldState,
} from "@maple/views/ui/field"
import { formDialog } from "@maple/views/ui/form-dialog"
import { AsyncData, Submodel } from "foldkit"
import type { HtmlBuilder } from "foldkit/html"
import { inputId } from "@maple/views/ui/combobox"
import { canSave, draftProblemOf, Message, type Model } from "./link-dialog"

type H = HtmlBuilder<Message>

const IDS = (model: Model): FieldIds => ({
	// The autocomplete's input, so a click on the label focuses it.
	control: inputId(model.service.id),
	label: "cost-link-service-label",
	description: "cost-link-service-description",
	error: "cost-link-service-error",
})

const STATE: FieldState = {
	isInvalid: false,
	isDirty: false,
	isFilled: false,
	isFocused: false,
	isTouched: false,
}

/** What the link covers, as the description says it. */
const SCOPE = {
	resource: "Charges for a resource of this name, from any provider,",
	cloud_service: "Charges for this cloud service that no resource link claims",
	account: "Charges in this account that no resource or cloud service link claims",
} as const satisfies Record<CostLinkMatch, string>

export const view = Submodel.defineView<Model, Message, Readonly<{ slotId: string }>>(
	(model, inputs, h: H) => {
		const target = model.target
		const link = target?.link ?? null
		const services = AsyncData.getOrElse(model.services, () => [])
		return formDialog(h, {
			slotId: inputs.slotId,
			model: model.dialog,
			toParentMessage: (message) => Message.GotDialogMessage({ message }),
			title:
				link === null
					? `Link ${target?.label ?? ""} to a service`
					: `Change the service of ${target?.label ?? ""}`,
			description: `${target === null ? "" : SCOPE[target.match]} count toward the service, in the history already read too. A charge its provider already attributes to a service keeps that one.`,
			onSubmit: Message.ClickedSave(),
			submitLabel: link === null ? "Link" : "Save",
			isPending: model.write === "Saving",
			isSubmitDisabled: !canSave(model) || model.write === "Removing",
			footerStart:
				link === null
					? undefined
					: button(
							h,
							{
								variant: "ghost",
								size: "sm",
								isLoading: model.write === "Removing",
								isDisabled: model.write === "Saving",
								attributes: [h.OnClick(Message.ClickedRemove())],
							},
							["Remove link"],
						),
			fields: [
				h.submodel({
					slotId: "cost-link-service",
					model: model.service,
					view: Autocomplete.view,
					toParentMessage: (message) => Message.GotServiceMessage({ message }),
					viewInputs: {
						items: services,
						ariaLabel: "Service",
						placeholder: "checkout-api",
						emptyText: AsyncData.isLoading(model.services)
							? "Reading your services"
							: AsyncData.isFailure(model.services)
								? "Couldn't read your services. Any name still works: press Enter to use it as typed"
								: "No traced service matches. Press Enter to use it as typed",
						hasStartAddon: false,
						hasClear: true,
						toView: ({ field: control, rest }) =>
							field(h, { state: STATE }, [
								fieldLabel(h, { ids: IDS(model), state: STATE }, "Service"),
								control,
								...rest,
								fieldDescription(
									h,
									{ ids: IDS(model), state: STATE },
									"Services that sent traces in the last day are suggested. Any name works, so a service yet to send traces can be linked now.",
								),
								...(draftProblemOf(model) === null && model.error === null
									? []
									: [
											fieldError(
												h,
												{
													ids: IDS(model),
													state: STATE,
													attributes: [h.Role("alert")],
												},
												draftProblemOf(model) ?? model.error ?? "",
											),
										]),
							]),
					},
				}),
			],
		})
	},
)

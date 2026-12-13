// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The dialog that links a row of the Cost page (a resource, a cloud service or an account) to the
 * telemetry service its cost belongs to. The services traced in the last day are suggested; any
 * name works. The page keys it per opening, holds `open`, and hears `RequestedClose` and `ChangedLinks`.
 */
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { COST_SERVICE_NAME_MAX_LENGTH, CostLinkMatch, CostServiceName } from "@maple/domain/cost"
import { CostServiceLink } from "@maple/domain/http"
import { CostServiceLinkId } from "@maple/primitives"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { AutocompleteView } from "@maple/views/kit/Autocomplete"
import { Button } from "@maple/views/kit/Button"
import { Combobox } from "@maple/views/kit/Combobox"
import { Field, FieldDescription, FieldError, type FieldIds, FieldLabel } from "@maple/views/kit/Field"
import { FormDialog } from "@maple/views/kit/FormDialog"
import { inputId } from "@maple/views/kit/combobox.helpers"
import type { FieldState } from "@maple/views/kit/field.helpers"
import { Number as Num, Effect, Result, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { MapleInternalApiClient } from "../../../../platform/api-clients"
import { ReadTopology } from "../../../../queries/deployments"
import { costOwner } from "../../../../kit/deployment-topology"
import { ListRecentServiceNames } from "../../../../queries/cost-page"
import { LinkTarget } from "./target"

export const LINK_DIALOG_ID = "cost-link-service"
const SERVICE_ID = `${LINK_DIALOG_ID}-service`

export const LinkDialogProps = Schema.Struct({
	orgId: Schema.String,
	canReadDeployments: Schema.optionalKey(Schema.Boolean),
	open: Schema.Boolean,
	target: Schema.NullOr(LinkTarget),
})
export type LinkDialogProps = typeof LinkDialogProps.Type

export const LinkDialogEvents = UiSchema.TaggedEnum({
	RequestedClose: {},
	/** A link was saved or removed: the page reads the links and the cost by service again. */
	ChangedLinks: { toast: Schema.String },
})

const Write = Schema.Literals(["Idle", "Saving", "Removing"])

const Msg = UiSchema.TaggedEnum({
	ChangedService: { value: Schema.String },
	PickedOwner: { value: Schema.String },
	RequestedClose: {},
	ClickedSave: {},
	SucceededSave: { link: CostServiceLink },
	ClickedRemove: {},
	SucceededRemove: {},
	FailedWrite: { failure: LoadFailure },
})
type Msg = typeof Msg.Type

/** Saves the link of a value: linking it again moves its link to the new service. */
export class PutCostServiceLink extends Command.Service<PutCostServiceLink>()("cost/PutServiceLink", {
	args: { match: CostLinkMatch, value: Schema.String, serviceName: Schema.String },
	success: Msg,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleInternalApiClient),
			(client) =>
				({ match, value, serviceName }) =>
					client.costServiceLinks.put({ payload: { match, value, serviceName } }).pipe(
						Effect.match({
							onSuccess: (link) => Msg.SucceededSave({ link }),
							onFailure: (error) => Msg.FailedWrite({ failure: toLoadFailure(error) }),
						}),
					),
		),
	)
}

export class RemoveCostServiceLink extends Command.Service<RemoveCostServiceLink>()(
	"cost/RemoveServiceLink",
	{ args: { id: CostServiceLinkId }, success: Msg },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleInternalApiClient),
			(client) =>
				({ id }) =>
					client.costServiceLinks.remove({ params: { id } }).pipe(
						Effect.match({
							onSuccess: () => Msg.SucceededRemove(),
							onFailure: (error) => Msg.FailedWrite({ failure: toLoadFailure(error) }),
						}),
					),
		),
	)
}

const LinkDialogModel = Schema.Struct({
	/** The service as typed. */
	draft: Schema.String,
	picked: Schema.optionalKey(Schema.String),
	pickCount: Schema.optionalKey(Schema.Number),
	write: Write,
	/** Why the last save or removal failed, shown until the dialog opens again. */
	error: Schema.NullOr(Schema.String),
})
export type LinkDialogModel = typeof LinkDialogModel.Type

export const LinkDialogDef = Html.component({
	name: "CostLinkDialog",
	props: LinkDialogProps,
	model: LinkDialogModel,
	message: Msg,
	events: LinkDialogEvents,
	queries: {
		topology: {
			query: ReadTopology,
			args: ({ props }) =>
				props.canReadDeployments &&
				props.open &&
				props.target?.match === "resource" &&
				!props.target.link
					? { orgId: props.orgId }
					: undefined,
		},
		// Read the first time it opens, and kept: a failed read is asked again on the next opening.
		services: {
			query: ListRecentServiceNames,
			args: ({ props }) => (props.open ? { orgId: props.orgId } : undefined),
		},
	},
})

const decodeServiceName = Schema.decodeUnknownResult(CostServiceName)

const draftOf = (model: LinkDialogModel): string => Str.trim(model.draft)

/** Why the typed service cannot be saved as it is, or null when it can. */
export const draftProblemOf = (model: LinkDialogModel): string | null =>
	Result.isSuccess(decodeServiceName(draftOf(model))) || draftOf(model).length === 0
		? null
		: `A service name is at most ${COST_SERVICE_NAME_MAX_LENGTH} bytes long.`

/** Save is offered once a valid service is named that differs from the one already linked. */
export const canSave = (model: LinkDialogModel, target: LinkTarget | null): boolean => {
	const draft = draftOf(model)
	return draft.length > 0 && draftProblemOf(model) === null && draft !== target?.link?.serviceName
}

const IDS: FieldIds = {
	// The autocomplete's input, so a click on the label focuses it.
	control: inputId(SERVICE_ID),
	label: "cost-link-service-label",
	description: "cost-link-service-description",
	error: "cost-link-service-error",
}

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

type Queries = Parameters<Parameters<typeof LinkDialogDef.view>[0]>[0]["queries"]
type H = Html.H<Msg>

const emptyTextOf = (services: Queries["services"]): string =>
	AsyncResult.isSuccess(services)
		? "No traced service matches. Press Enter to use it as typed"
		: AsyncResult.isFailure(services)
			? "Couldn't read your services. Any name still works: press Enter to use it as typed"
			: "Reading your services"

const ServiceField = (
	h: H,
	model: LinkDialogModel,
	props: LinkDialogProps,
	services: Queries["services"],
) => {
	const items = AsyncResult.isSuccess(services) ? services.value : []
	const problem = draftProblemOf(model) ?? model.error
	return Combobox(h, {
		key: `${SERVICE_ID}${model.pickCount ?? ""}`,
		props: {
			id: SERVICE_ID,
			mode: "autocomplete",
			items,
			selected: [],
			initialInput: model.picked ?? props.target?.link?.serviceName ?? "",
		},
		onEmit: (event) =>
			event._tag === "ChangedInput" || event._tag === "ChangedValue"
				? Msg.ChangedService({ value: event.value })
				: undefined,
		view: (combobox) => {
			const { field, rest } = AutocompleteView(h, combobox, {
				items,
				ariaLabel: "Service",
				placeholder: "checkout-api",
				emptyText: emptyTextOf(services),
				hasStartAddon: false,
				hasClear: true,
			})
			return Field(h, { state: STATE }).children(
				FieldLabel(h, { ids: IDS, state: STATE }).children("Service"),
				field,
				rest,
				FieldDescription(h, { ids: IDS, state: STATE }).children(
					"Services that sent traces in the last day are suggested. Any name works, so a service yet to send traces can be linked now.",
				),
				problem !== null &&
					FieldError(h, { ids: IDS, state: STATE }).attr("role", "alert").children(problem),
			)
		},
	})
}

/** The LinkDialog init, update and view; tests make it again over a seeded Model. */
export const linkDialogImpl: Parameters<typeof LinkDialogDef.make>[0] = {
	init: ($) => $.set({ draft: $.props.target?.link?.serviceName ?? "", write: "Idle", error: null }),
	update: {
		PickedOwner: ($, { value }) =>
			$.evolve({ draft: value, picked: value, pickCount: Num.increment($.model.pickCount ?? 0) }),
		ChangedService: ($, { value }) => $.evolve({ draft: value }),
		// A write in flight keeps the dialog: its answer decides whether it closes.
		RequestedClose: ($) =>
			$.model.write !== "Idle" ? $.model : $.emit(LinkDialogEvents.RequestedClose()),
		ClickedSave: ($) => {
			const target = $.props.target
			if (target === null || $.model.write !== "Idle" || !canSave($.model, target)) return $.model
			return $.evolve({ write: "Saving", error: null }).run(
				PutCostServiceLink.make({
					match: target.match,
					value: target.value,
					serviceName: draftOf($.model),
				}),
			)
		},
		SucceededSave: ($, { link }) =>
			$.evolve({ write: "Idle" }).emit(
				LinkDialogEvents.ChangedLinks({
					toast: `${$.props.target?.label ?? link.value} linked to ${link.serviceName}`,
				}),
			),
		ClickedRemove: ($) => {
			const link = $.props.target?.link ?? null
			return link === null || $.model.write !== "Idle"
				? $.model
				: $.evolve({ write: "Removing", error: null }).run(
						RemoveCostServiceLink.make({ id: link.id }),
					)
		},
		SucceededRemove: ($) =>
			$.evolve({ write: "Idle" }).emit(
				LinkDialogEvents.ChangedLinks({
					toast: `${$.props.target?.label ?? "This row"} is no longer linked`,
				}),
			),
		FailedWrite: ($, { failure }) => $.evolve({ write: "Idle", error: failure.message }),
	},
	view: (h, model) => {
		const props = h.props
		const target = props.target
		const link = target?.link ?? null
		const owner =
			target && !link && AsyncResult.isSuccess(h.queries.topology)
				? costOwner(h.queries.topology.value, target.value)
				: undefined
		return FormDialog(h, {
			id: LINK_DIALOG_ID,
			open: props.open,
			onClose: Msg.RequestedClose(),
			title:
				link === null
					? `Link ${target?.label ?? ""} to a service`
					: `Change the service of ${target?.label ?? ""}`,
			description: `${target === null ? "" : SCOPE[target.match]} count toward the service, in the history already read too. A charge its provider already attributes to a service keeps that one.`,
			onSubmit: Msg.ClickedSave(),
			submitLabel: link === null ? "Link" : "Save",
			isPending: model.write === "Saving",
			isSubmitDisabled: !canSave(model, target) || model.write === "Removing",
			footerStart:
				link === null
					? undefined
					: Button(
							h,
							{
								variant: "ghost",
								size: "sm",
								isLoading: model.write === "Removing",
								isDisabled: model.write === "Saving",
							},
							["Remove link"],
						).on("click", Msg.ClickedRemove()),
			fields: [
				ServiceField(h, model, props, h.queries.services),
				...(owner && model.draft !== owner
					? [
							Button(h, { variant: "outline", size: "sm", type: "button" }, [
								"Use " + owner + " from deployment wiring",
							]).on("click", Msg.PickedOwner({ value: owner })),
						]
					: []),
			],
		})
	},
}

export const LinkDialogNoDeps = LinkDialogDef.make(linkDialogImpl)

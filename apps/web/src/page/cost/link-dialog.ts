import { COST_SERVICE_NAME_MAX_LENGTH, CostLinkMatch, CostServiceName } from "@maple/domain/cost"
import { CostServiceLink } from "@maple/domain/http"
import { CostServiceLinkId } from "@maple/primitives"
import { LoadFailure, settleTo } from "@maple/views/data/load-failure"
import * as Combobox from "@maple/views/ui/combobox"
import * as Dialog from "@maple/views/ui/dialog"
import { Effect, Result, Schema, String as Str } from "effect"
import { AsyncData, Command, type Update } from "foldkit"
import { defineMessageUnion } from "foldkit/message"
import { MapleInternalApiClient } from "../../platform/api-clients"
import type { Resources } from "../../platform/resources"
import { readRecentServiceNames } from "../alerts/shared/services"

// The dialog that links a row of the Cost page (a resource, a cloud service or an account) to the
// telemetry service its cost belongs to. The service names come from the last day's traces, read
// the first time it opens: the page itself never reads telemetry.

/** What the dialog links: the row's field and value, its name on the page, and the link it has. */
export const LinkTarget = Schema.Struct({
	match: CostLinkMatch,
	value: Schema.String,
	label: Schema.String,
	link: Schema.NullOr(CostServiceLink),
})
export type LinkTarget = typeof LinkTarget.Type

export const ServiceNames = AsyncData.Schema(Schema.Array(Schema.String), LoadFailure)

export const Model = Schema.Struct({
	dialog: Dialog.Model,
	target: Schema.NullOr(LinkTarget),
	service: Combobox.Model,
	services: ServiceNames.schema,
	write: Schema.Literals(["Idle", "Saving", "Removing"]),
	/** Why the last save or removal failed, shown until the dialog opens again. */
	error: Schema.NullOr(Schema.String),
	/** An Escape that closed the suggestions: the same keydown reaching the dialog is dropped. */
	isEscapeConsumed: Schema.Boolean,
})
export type Model = typeof Model.Type

export const init = (id: string): Model => ({
	dialog: Dialog.init(id, "dialog"),
	target: null,
	service: Combobox.init(`${id}-service`, "autocomplete"),
	services: AsyncData.Idle(),
	write: "Idle",
	error: null,
	isEscapeConsumed: false,
})

export const Message = defineMessageUnion({
	GotDialogMessage: { message: Dialog.Message },
	GotServiceMessage: { message: Combobox.Message },
	CompletedFetchServices: { result: Schema.Result(Schema.Array(Schema.String), LoadFailure) },
	ClickedSave: {},
	CompletedSave: { result: Schema.Result(CostServiceLink, LoadFailure) },
	ClickedRemove: {},
	CompletedRemove: { result: Schema.Result(Schema.Void, LoadFailure) },
})
export type Message = typeof Message.Type

export const OutMessage = defineMessageUnion({
	/** A link was saved or removed: the page reads the links and the cost by service again. */
	ChangedLinks: { toast: Schema.String },
})
export type OutMessage = typeof OutMessage.Type

export type Return = Update.ReturnWithOutMessage<Model, Message, OutMessage, Resources>

const FetchServiceNames = Command.define("FetchCostLinkServiceNames", {
	messages: [Message.CompletedFetchServices],
	execute: readRecentServiceNames.pipe(settleTo((result) => Message.CompletedFetchServices({ result }))),
})

export const PutCostServiceLink = Command.define("PutCostServiceLink", {
	args: { match: CostLinkMatch, value: Schema.String, serviceName: Schema.String },
	messages: [Message.CompletedSave],
	execute: ({ match, value, serviceName }) =>
		Effect.flatMap(MapleInternalApiClient, (client) =>
			client.costServiceLinks.put({ payload: { match, value, serviceName } }),
		).pipe(settleTo((result) => Message.CompletedSave({ result }))),
})

export const RemoveCostServiceLink = Command.define("RemoveCostServiceLink", {
	args: { id: CostServiceLinkId },
	messages: [Message.CompletedRemove],
	execute: ({ id }) =>
		Effect.flatMap(MapleInternalApiClient, (client) =>
			client.costServiceLinks.remove({ params: { id } }),
		).pipe(
			Effect.asVoid,
			settleTo((result) => Message.CompletedRemove({ result })),
		),
})

const decodeServiceName = Schema.decodeUnknownResult(CostServiceName)

/** The service as typed, trimmed. */
export const serviceDraftOf = (model: Model): string => Str.trim(model.service.inputValue)

/** Why the typed service cannot be saved as it is, or null when it can. */
export const draftProblemOf = (model: Model): string | null =>
	Result.isSuccess(decodeServiceName(serviceDraftOf(model))) || serviceDraftOf(model).length === 0
		? null
		: `A service name is at most ${COST_SERVICE_NAME_MAX_LENGTH} bytes long.`

/** Save is offered once a valid service is named that differs from the one already linked. */
export const canSave = (model: Model): boolean => {
	const draft = serviceDraftOf(model)
	return draft.length > 0 && draftProblemOf(model) === null && draft !== model.target?.link?.serviceName
}

const liftDialog = (model: Model, step: ReturnType<typeof Dialog.update>): Return => ({
	model: { ...model, dialog: step.model },
	commands: Command.mapMessages(step.commands ?? [], (message) => Message.GotDialogMessage({ message })),
})

/** Opens on `target`, its current service filled in; the service names are read once. */
export const open = (model: Model, target: LinkTarget): Return => {
	const fresh = init(model.dialog.id)
	// Read once, and again after a read that failed: a passing outage must not leave no suggestions.
	const isFirstOpen = AsyncData.isIdle(model.services) || AsyncData.isFailure(model.services)
	const opened = liftDialog(
		{
			...fresh,
			dialog: model.dialog,
			target,
			service: { ...fresh.service, inputValue: target.link?.serviceName ?? "" },
			services: isFirstOpen ? AsyncData.Loading() : model.services,
		},
		Dialog.open(model.dialog),
	)
	return {
		...opened,
		commands: [...(opened.commands ?? []), ...(isFirstOpen ? [FetchServiceNames()] : [])],
	}
}

const closeWith = (model: Model, toast: string): Return => ({
	...liftDialog({ ...model, write: "Idle" }, Dialog.close(model.dialog)),
	outMessage: OutMessage.ChangedLinks({ toast }),
})

export const update = (model: Model, message: Message): Return =>
	Message.match<Return>(message, {
		GotDialogMessage: ({ message: child }) => {
			if (child._tag === "PressedEscape" && model.isEscapeConsumed) {
				return { model: { ...model, isEscapeConsumed: false } }
			}
			return model.write !== "Idle" && Dialog.isDismissal(child)
				? { model }
				: liftDialog(model, Dialog.update(model.dialog, child))
		},
		GotServiceMessage: ({ message: child }) => {
			const step = Combobox.update(model.service, child)
			// Base UI's floating tree: Escape in an open popup closes only the popup, not the dialog.
			const isEscapeConsumed =
				child._tag === "PressedInputKey" && child.key === "Escape" && model.service.isOpen
			return {
				model: { ...model, service: step.model, isEscapeConsumed },
				commands: Command.mapMessages(step.commands ?? [], (inner) =>
					Message.GotServiceMessage({ message: inner }),
				),
			}
		},
		CompletedFetchServices: ({ result }) => ({
			model: { ...model, services: AsyncData.settle(model.services, result) },
		}),
		ClickedSave: () => {
			const target = model.target
			if (target === null || model.write !== "Idle" || !canSave(model)) return { model }
			return {
				model: { ...model, write: "Saving", error: null },
				commands: [
					PutCostServiceLink({
						match: target.match,
						value: target.value,
						serviceName: serviceDraftOf(model),
					}),
				],
			}
		},
		CompletedSave: ({ result }) =>
			Result.match(result, {
				onSuccess: (link) =>
					closeWith(model, `${model.target?.label ?? link.value} linked to ${link.serviceName}`),
				onFailure: (failure) => ({ model: { ...model, write: "Idle", error: failure.message } }),
			}),
		ClickedRemove: () => {
			const link = model.target?.link
			if (link === undefined || link === null || model.write !== "Idle") return { model }
			return {
				model: { ...model, write: "Removing", error: null },
				commands: [RemoveCostServiceLink({ id: link.id })],
			}
		},
		CompletedRemove: ({ result }) =>
			Result.match(result, {
				onSuccess: () => closeWith(model, `${model.target?.label ?? "This row"} is no longer linked`),
				onFailure: (failure) => ({ model: { ...model, write: "Idle", error: failure.message } }),
			}),
	})

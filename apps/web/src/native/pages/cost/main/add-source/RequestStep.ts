// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The add-source dialog's request step: the provider someone wants Maple to read cost from, and
 * why. Opened from the providers, with the search that found nothing as the provider.
 */
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import {
	FEATURE_REQUEST_NOTE_MAX_LENGTH,
	FEATURE_REQUEST_SUBJECT_MAX_LENGTH,
	FeatureRequestPayload,
} from "@maple/domain/http"
import { failureMessage, toLoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import {
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogPanel,
	DialogTitle,
} from "@maple/views/kit/DialogView"
import * as Field from "@maple/views/kit/Field"
import { FormDialogForm } from "@maple/views/kit/FormDialog"
import { VStack } from "@maple/views/kit/Stack"
import { Textarea } from "@maple/views/kit/Textarea"
import { Effect, Schema, String as Str } from "effect"
import { MapleInternalApiClient } from "../../../../../platform/api-clients"
import { ADD_DIALOG_ID, AddSourceFrame, StepPropsFields } from "./parts"

const ID_PREFIX = "cost-request"

export const RequestStepProps = Schema.Struct({
	...StepPropsFields,
	/** What the providers' search held: usually the provider they wanted. */
	subject: Schema.String,
})

/** What the request step tells the dialog. */
export const RequestStepEvents = UiSchema.TaggedEnum({
	ClickedBack: {},
	RequestedClose: {},
	ChangedSaving: { isSaving: Schema.Boolean },
	/** The request is stored: the dialog closes and thanks them. */
	Sent: {},
})

const Msg = UiSchema.TaggedEnum({
	ChangedSubject: { value: Schema.String },
	FocusedSubject: {},
	BlurredSubject: {},
	ChangedNote: { value: Schema.String },
	Submitted: {},
	ClickedBack: {},
	RequestedClose: {},
	SucceededSend: {},
	FailedSend: { message: Schema.String },
})

/** Stores the request, under the cost-source area. */
export class SendCostSourceRequest extends Command.Service<SendCostSourceRequest>()(
	"cost/SendSourceRequest",
	{ args: { subject: Schema.String, note: Schema.String }, success: Msg },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleInternalApiClient),
			(client) =>
				({ subject, note }) =>
					client.featureRequests
						.create({
							payload: new FeatureRequestPayload(
								note === ""
									? { area: "cost_source", subject }
									: { area: "cost_source", subject, note },
							),
						})
						.pipe(
							Effect.match({
								onSuccess: () => Msg.SucceededSend(),
								onFailure: (raw) =>
									Msg.FailedSend({ message: failureMessage(toLoadFailure(raw)) }),
							}),
						),
		),
	)
}

const RequestStepModel = Schema.Struct({
	subject: Field.Model,
	note: Schema.String,
	isSending: Schema.Boolean,
	/** Why the last send failed, or why it was not sent, until the subject changes or it is sent again. */
	error: Schema.NullOr(Schema.String),
})
type RequestStepModel = typeof RequestStepModel.Type

export const RequestStepDef = Html.component({
	name: "CostRequestStep",
	props: RequestStepProps,
	model: RequestStepModel,
	message: Msg,
	events: RequestStepEvents,
})

/** Whether Submit would send: a subject is typed and nothing is in flight. */
const canSubmit = (model: RequestStepModel): boolean =>
	!model.isSending && Str.trim(model.subject.value) !== ""

const SUBJECT_IDS: Field.FieldIds = {
	control: `${ID_PREFIX}-subject`,
	label: `${ID_PREFIX}-subject-label`,
	error: `${ID_PREFIX}-subject-error`,
	description: `${ID_PREFIX}-subject-description`,
}
const NOTE_IDS: Field.FieldIds = {
	control: `${ID_PREFIX}-note`,
	label: `${ID_PREFIX}-note-label`,
	error: `${ID_PREFIX}-note-error`,
	description: `${ID_PREFIX}-note-description`,
}

/** The RequestStep init, update and view; tests make it again over a seeded Model. */
export const requestStepImpl: Parameters<typeof RequestStepDef.make>[0] = {
	init: ($) =>
		$.set({ subject: Field.init(Str.trim($.props.subject)), note: "", isSending: false, error: null }),
	update: {
		ChangedSubject: ($, { value }) =>
			$.model.isSending
				? $.model
				: $.evolve({ subject: Field.changedValue($.model.subject, value), error: null }),
		FocusedSubject: ($) => $.evolve({ subject: Field.focusedControl($.model.subject) }),
		BlurredSubject: ($) => $.evolve({ subject: Field.blurredControl($.model.subject) }),
		ChangedNote: ($, { value }) => ($.model.isSending ? $.model : $.evolve({ note: value })),
		Submitted: ($) => {
			const subject = Str.trim($.model.subject.value)
			const note = Str.trim($.model.note)
			if (!canSubmit($.model)) return $.model
			// The request refuses longer text before it is sent, which would leave it unanswered.
			if (subject.length > FEATURE_REQUEST_SUBJECT_MAX_LENGTH)
				return $.evolve({ error: "Use a shorter name." })
			if (note.length > FEATURE_REQUEST_NOTE_MAX_LENGTH)
				return $.evolve({
					error: `Keep the note under ${FEATURE_REQUEST_NOTE_MAX_LENGTH} characters.`,
				})
			return $.evolve({ isSending: true, error: null })
				.run(SendCostSourceRequest.make({ subject, note }))
				.emit(RequestStepEvents.ChangedSaving({ isSaving: true }))
		},
		ClickedBack: ($) => ($.model.isSending ? $.model : $.emit(RequestStepEvents.ClickedBack())),
		RequestedClose: ($) => ($.model.isSending ? $.model : $.emit(RequestStepEvents.RequestedClose())),
		SucceededSend: ($) =>
			$.evolve({ isSending: false })
				.emit(RequestStepEvents.ChangedSaving({ isSaving: false }))
				.emit(RequestStepEvents.Sent()),
		FailedSend: ($, { message }) =>
			$.evolve({ isSending: false, error: message }).emit(
				RequestStepEvents.ChangedSaving({ isSaving: false }),
			),
	},
	view: (h, model) => {
		const subjectState = Field.stateOf(model.subject, model.error !== null)
		const noteState = Field.stateOf(Field.init(model.note), false)
		return AddSourceFrame(h, {
			open: h.props.open,
			onClose: Msg.RequestedClose(),
			content: () => [
				FormDialogForm(h, canSubmit(model) ? Msg.Submitted() : undefined).children(
					DialogHeader(h, "dialog").children(
						DialogTitle(h, "dialog", ADD_DIALOG_ID).children("Request a provider"),
						DialogDescription(h, "dialog", ADD_DIALOG_ID).children(
							"Tell us where else your money goes. Requests decide which source Maple reads next.",
						),
					),
					DialogPanel(h, "dialog", ADD_DIALOG_ID).children(
						VStack(h, { gap: "4" }).children(
							Field.Field(h, { state: subjectState }).children(
								Field.FieldLabel(h, { ids: SUBJECT_IDS, state: subjectState }).children(
									"Provider",
								),
								Field.FieldInput(h, { ids: SUBJECT_IDS, state: subjectState })
									// Disabled as the Foldkit form disabled it: the attribute alone, no `data-disabled`.
									.disabled(model.isSending)
									.attrs({
										placeholder: "Hetzner, Datadog, Snowflake…",
										autocomplete: "off",
										maxlength: String(FEATURE_REQUEST_SUBJECT_MAX_LENGTH),
									})
									.value(model.subject.value)
									.on("input", ({ value }) => Msg.ChangedSubject({ value }))
									.on("focus", Msg.FocusedSubject())
									.on("blur", Msg.BlurredSubject()),
								model.error !== null &&
									Field.FieldError(h, { ids: SUBJECT_IDS, state: subjectState })
										.attr("role", "alert")
										.children(model.error),
							),
							Field.Field(h, { state: noteState }).children(
								Field.FieldLabel(h, { ids: NOTE_IDS, state: noteState }).children(
									"What would you want to see? (optional)",
								),
								Textarea(h, { id: NOTE_IDS.control, isDisabled: model.isSending })
									.attrs({
										"aria-labelledby": NOTE_IDS.label,
										"aria-describedby": NOTE_IDS.description,
										rows: "3",
									})
									.value(model.note)
									.on("input", ({ value }) => Msg.ChangedNote({ value })),
								Field.FieldDescription(h, { ids: NOTE_IDS, state: noteState }).children(
									"For example the products, projects or accounts you would split the cost by.",
								),
							),
						),
					),
					DialogFooter(h, "dialog").children(
						Button(h, { variant: "outline", isDisabled: model.isSending }, ["Back"]).on(
							"click",
							Msg.ClickedBack(),
						),
						Button(
							h,
							{ type: "submit", isLoading: model.isSending, isDisabled: !canSubmit(model) },
							["Send request"],
						),
					),
				),
			],
		})
	},
}

export const RequestStepNoDeps = RequestStepDef.make(requestStepImpl)

export const RequestStep = RequestStepNoDeps.pipe(Component.provide([SendCostSourceRequest.layer]))

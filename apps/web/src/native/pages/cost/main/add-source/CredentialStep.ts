// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The add-source dialog's credential form: adding a provider's source by pasting a key or token,
 * or replacing the credential of the one that exists. The secret stays in this component's Model
 * and the save's args; no event carries it (`docs/secret-encryption.md`: the API encrypts it).
 */
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import {
	AnthropicCostKeyRequest,
	CloudflareCostTokenRequest,
	MorphCostKeyRequest,
	OpenAiCostKeyRequest,
	OpenRouterKeyUpdateRequest,
} from "@maple/domain/http"
import { failureMessage, type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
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
import { TextLink } from "@maple/views/kit/TextLink"
import { Effect, Schema, String as Str } from "effect"
import { MapleInternalApiClient } from "../../../../../platform/api-clients"
import { CREDENTIAL_COPY } from "../../shared/credential-copy"
import { COST_PROVIDERS, CredentialProvider } from "../../shared/providers"
import { ADD_DIALOG_ID, AddSourceFrame, AddTrail, StepEvents, StepPropsFields } from "./parts"

export const CredentialStepProps = Schema.Struct({
	...StepPropsFields,
	provider: CredentialProvider,
	/** The org has this provider's source: the form replaces its credential. */
	isReplacing: Schema.Boolean,
})

const Msg = UiSchema.TaggedEnum({
	ChangedDraft: { value: Schema.String },
	FocusedDraft: {},
	BlurredDraft: {},
	Submitted: {},
	ClickedBack: {},
	RequestedClose: {},
	SucceededSave: {},
	FailedSave: { message: Schema.String },
})

/** A write's answer as the page reads it: whether it worked, and why not. */
const written = <A, E>(write: Effect.Effect<A, E>): Effect.Effect<void, LoadFailure> =>
	write.pipe(Effect.asVoid, Effect.mapError(toLoadFailure))

/** The provider's save: the API checks the credential with the provider, then stores it encrypted. */
const save = (provider: CredentialProvider, secret: string) =>
	Effect.flatMap(MapleInternalApiClient, (client): Effect.Effect<void, LoadFailure> => {
		switch (provider) {
			case "openrouter":
				return written(
					client.openRouterCost.set({
						payload: new OpenRouterKeyUpdateRequest({ apiKey: secret }),
					}),
				)
			case "cloudflare":
				return written(
					client.cloudflareCost.set({
						payload: new CloudflareCostTokenRequest({ apiToken: secret }),
					}),
				)
			case "anthropic":
				return written(
					client.anthropicCost.set({ payload: new AnthropicCostKeyRequest({ apiKey: secret }) }),
				)
			case "openai":
				return written(
					client.openaiCost.set({ payload: new OpenAiCostKeyRequest({ apiKey: secret }) }),
				)
			case "morph":
				return written(client.morphCost.set({ payload: new MorphCostKeyRequest({ apiKey: secret }) }))
		}
	})

/**
 * Saves the org's credential for `provider`, which makes (or keeps) its cost source. The secret is
 * an arg not named like an id, so the tracer redacts it.
 */
export class SaveCostCredential extends Command.Service<SaveCostCredential>()("cost/SaveCredential", {
	args: { provider: CredentialProvider, secret: Schema.String },
	success: Msg,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleInternalApiClient),
			(client) =>
				({ provider, secret }) =>
					save(provider, secret).pipe(
						Effect.provideService(MapleInternalApiClient, client),
						Effect.match({
							onSuccess: () => Msg.SucceededSave(),
							onFailure: (error) =>
								Msg.FailedSave({ message: failureMessage(toLoadFailure(error)) }),
						}),
					),
		),
	)
}

const CredentialStepModel = Schema.Struct({
	draft: Field.Model,
	/** Why the last save was refused, shown under the field until the credential changes. */
	error: Schema.NullOr(Schema.String),
	isSaving: Schema.Boolean,
})

export const CredentialStepDef = Html.component({
	name: "CostCredentialStep",
	props: CredentialStepProps,
	model: CredentialStepModel,
	message: Msg,
	events: StepEvents,
})

const IDS: Field.FieldIds = {
	control: "cost-source-credential",
	label: "cost-source-credential-label",
	error: "cost-source-credential-error",
	description: "cost-source-credential-description",
}

/** The CredentialStep init, update and view; tests make it again over a seeded Model. */
export const credentialStepImpl: Parameters<typeof CredentialStepDef.make>[0] = {
	init: ($) => $.set({ draft: Field.init(), error: null, isSaving: false }),
	update: {
		// A save in flight keeps the field as it was sent.
		ChangedDraft: ($, { value }) =>
			$.model.isSaving
				? $.model
				: // The refusal was about the credential that was there.
					$.evolve({ draft: Field.changedValue($.model.draft, value), error: null }),
		FocusedDraft: ($) => $.evolve({ draft: Field.focusedControl($.model.draft) }),
		BlurredDraft: ($) => $.evolve({ draft: Field.blurredControl($.model.draft) }),
		Submitted: ($) => {
			const secret = Str.trim($.model.draft.value)
			if (secret === "" || $.model.isSaving) return $.model
			const copy = CREDENTIAL_COPY[$.props.provider]
			// The request refuses a longer one before it is sent, which would leave the save unanswered.
			if (secret.length > copy.field.maxLength) return $.evolve({ error: copy.field.tooLong })
			return $.evolve({ isSaving: true, error: null })
				.run(SaveCostCredential.make({ provider: $.props.provider, secret }))
				.emit(StepEvents.ChangedSaving({ isSaving: true }))
		},
		ClickedBack: ($) => ($.model.isSaving ? $.model : $.emit(StepEvents.ClickedBack())),
		// A save in flight keeps the dialog: its answer decides whether it closes.
		RequestedClose: ($) => ($.model.isSaving ? $.model : $.emit(StepEvents.RequestedClose())),
		SucceededSave: ($) => {
			const copy = CREDENTIAL_COPY[$.props.provider]
			return $.evolve({ isSaving: false })
				.emit(StepEvents.ChangedSaving({ isSaving: false }))
				.emit(
					$.props.isReplacing
						? StepEvents.Added({
								title: copy.replace.toast,
								description: "The next sync runs within a few minutes.",
							})
						: StepEvents.Added({
								title: copy.add.toast,
								description: "The first sync runs within a few minutes.",
							}),
				)
		},
		// A refused credential keeps the dialog open with the reason under the field.
		FailedSave: ($, { message }) =>
			$.evolve({ isSaving: false, error: message }).emit(StepEvents.ChangedSaving({ isSaving: false })),
	},
	view: (h, model) => {
		const { provider, isReplacing } = h.props
		const copy = CREDENTIAL_COPY[provider]
		const text = isReplacing ? copy.replace : copy.add
		const state = Field.stateOf(model.draft, model.error !== null)
		const canSubmit = !model.isSaving && Str.trim(model.draft.value) !== ""
		return AddSourceFrame(h, {
			open: h.props.open,
			onClose: Msg.RequestedClose(),
			content: (dialog) => [
				FormDialogForm(h, canSubmit ? Msg.Submitted() : undefined).children(
					DialogHeader(h, "dialog").children(
						DialogTitle(h, "dialog", ADD_DIALOG_ID).children(text.title),
						// A replace is one step: no trail.
						!isReplacing && AddTrail(h, COST_PROVIDERS[provider].name),
						DialogDescription(h, "dialog", ADD_DIALOG_ID).children(text.description),
					),
					DialogPanel(h, "dialog", ADD_DIALOG_ID).children(
						Field.Field(h, { state }).children(
							Field.FieldLabel(h, { ids: IDS, state }).children(copy.field.label),
							Field.FieldInput(h, { ids: IDS, state })
								// Disabled as the Foldkit form disabled it: the attribute alone, no `data-disabled`.
								.disabled(model.isSaving)
								.attrs({
									type: "password",
									autocomplete: "off",
									placeholder: copy.field.placeholder,
								})
								.value(model.draft.value)
								.on("input", ({ value }) => Msg.ChangedDraft({ value }))
								.on("focus", Msg.FocusedDraft())
								.on("blur", Msg.BlurredDraft()),
							model.error !== null &&
								Field.FieldError(h, { ids: IDS, state })
									.attr("role", "alert")
									.children(model.error),
							Field.FieldDescription(h, { ids: IDS, state }).children(
								copy.field.help.before,
								TextLink(h, {
									href: copy.field.help.href,
									tone: "inherit",
									className: "underline",
								})
									.attrs({ target: "_blank", rel: "noreferrer" })
									.children(copy.field.help.link),
								copy.field.help.after,
							),
						),
					),
					DialogFooter(h, "dialog").children(
						// A replace has no providers to go back to.
						isReplacing
							? model.isSaving
								? Button(h, { variant: "outline", isDisabled: true }, ["Cancel"])
								: dialog.close(
										Button(h, { variant: "outline", isDisabled: false }, ["Cancel"]),
									)
							: Button(h, { variant: "outline", isDisabled: model.isSaving }, ["Back"]).on(
									"click",
									Msg.ClickedBack(),
								),
						Button(h, { type: "submit", isLoading: model.isSaving, isDisabled: !canSubmit }, [
							isReplacing ? copy.replace.label : "Add source",
						]),
					),
				),
			],
		})
	},
}

export const CredentialStepNoDeps = CredentialStepDef.make(credentialStepImpl)

export const CredentialStep = CredentialStepNoDeps.pipe(Component.provide([SaveCostCredential.layer]))

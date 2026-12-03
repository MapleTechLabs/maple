// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Domains tab's add and verify dialogs. */
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import {
	Field,
	FieldDescription,
	type FieldIds,
	FieldInput,
	FieldLabel,
	type FieldState,
} from "@maple/views/kit/Field"
import { FormDialog } from "@maple/views/kit/FormDialog"
import { HStack } from "@maple/views/kit/Stack"
import { String as Str } from "effect"
import { DomainsTabMessage as Msg, isAddOpen, isOnDomain, normalizeDomain } from "./model"
import type { DomainsCtx } from "./view"

type H = Html.H<Msg>

const DOMAIN_IDS: FieldIds = {
	control: "domain-name",
	label: "domain-name-label",
	error: "domain-name-error",
}
const EMAIL_IDS: FieldIds = {
	control: "domain-email",
	label: "domain-email-label",
	error: "domain-email-error",
	description: "domain-email-hint",
}
const CODE_IDS: FieldIds = { control: "domain-code", label: "domain-code-label", error: "domain-code-error" }

/** A control's state: filled once it holds text (dirty and touched are not tracked). */
const stateOf = (value: string): FieldState => ({
	isInvalid: false,
	isDirty: false,
	isFilled: value !== "",
	isFocused: false,
	isTouched: false,
})

export const AddDialog = (h: H, ctx: DomainsCtx) => {
	const state = stateOf(ctx.model.domainDraft)
	return FormDialog(h, {
		id: "domain-add",
		open: isAddOpen(ctx.model, ctx.props),
		onClose: Msg.ClosedAdd(),
		title: "Add domain",
		description: "Next you'll confirm it with a code sent to an address on the domain.",
		onSubmit: Msg.SubmittedAdd(),
		submitLabel: "Add domain",
		isPending: ctx.model.isAdding,
		isSubmitDisabled: normalizeDomain(ctx.model.domainDraft).length === 0,
		fields: [
			Field(h, { state }).children(
				FieldLabel(h, { ids: DOMAIN_IDS, state }).children("Domain"),
				FieldInput(h, { ids: DOMAIN_IDS, state })
					.attrs({ placeholder: "acme.com", autocomplete: "off" })
					.value(ctx.model.domainDraft)
					.on("input", ({ value }) => Msg.ChangedDomain({ value })),
			),
		],
	})
}

const CodeStepActions = (h: H, isPending: boolean) =>
	HStack(h, { gap: "1" }).children(
		Button(h, { variant: "ghost", size: "sm", isDisabled: isPending }, ["Resend code"]).on(
			"click",
			Msg.ClickedResendCode(),
		),
		Button(h, { variant: "ghost", size: "sm", isDisabled: isPending }, ["Use another address"]).on(
			"click",
			Msg.ClickedChangeEmail(),
		),
	)

const CodeField = (h: H, value: string) => {
	const state = stateOf(value)
	return Field(h, { state }).children(
		FieldLabel(h, { ids: CODE_IDS, state }).children("Code"),
		FieldInput(h, { ids: CODE_IDS, state })
			.attrs({
				placeholder: "123456",
				autocomplete: "one-time-code",
				inputmode: "numeric",
				maxlength: "6",
			})
			.value(value)
			.on("input", ({ value: next }) => Msg.ChangedCode({ value: next })),
	)
}

const EmailField = (h: H, value: string, name: string) => {
	const isWrong = Str.trim(value).length > 0 && !isOnDomain(value, name)
	const state = stateOf(value)
	const shown = { ...state, isInvalid: isWrong }
	return Field(h, { state: shown }).children(
		FieldLabel(h, { ids: EMAIL_IDS, state }).children("Email address"),
		FieldInput(h, { ids: EMAIL_IDS, state: shown })
			.attrs({ type: "email", placeholder: `you@${name}` })
			.value(value)
			.on("input", ({ value: next }) => Msg.ChangedEmail({ value: next })),
		FieldDescription(h, { ids: EMAIL_IDS, state, className: cn(isWrong && "text-destructive") }).children(
			isWrong ? `Use an address that ends in @${name}.` : "Any inbox on the domain works.",
		),
	)
}

export const VerifyDialog = (h: H, ctx: DomainsCtx) => {
	const { model } = ctx
	const verifying = model.verifying
	const name = verifying?.name ?? ""
	const isCode = verifying?.step === "code"
	return FormDialog(h, {
		id: "domain-verify",
		open: verifying !== null,
		onClose: Msg.ClosedVerify(),
		title: `Verify ${name}`,
		description: isCode
			? `Enter the code sent to ${verifying?.email ?? ""}.`
			: `We'll email a code to an address on ${name} to prove your team owns it.`,
		onSubmit: Msg.SubmittedVerify(),
		submitLabel: isCode ? "Verify" : "Send code",
		isPending: model.isVerifyPending,
		isSubmitDisabled: isCode
			? Str.trim(model.codeDraft).length === 0
			: !isOnDomain(model.emailDraft, name),
		footerStart: isCode ? CodeStepActions(h, model.isVerifyPending) : undefined,
		fields: [isCode ? CodeField(h, model.codeDraft) : EmailField(h, model.emailDraft, name)],
	})
}

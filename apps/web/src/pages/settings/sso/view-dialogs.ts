/** The SSO & SCIM tab's dialogs: add and remove a domain, the connection, break-glass, SCIM, add-ons. */
import { type EnterpriseSsoDocument, ssoProtocolOf } from "@maple/domain/http"
import { Alert, AlertDescription } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { CopyableField } from "@maple/views/kit/CopyableField"
import { Dialog } from "@maple/views/kit/Dialog"
import {
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogPanel,
	DialogPortal,
	DialogTitle,
} from "@maple/views/kit/DialogView"
import {
	Field,
	FieldDescription,
	FieldGroupLabel,
	type FieldIds,
	FieldInput,
	FieldLabel,
	type FieldState,
} from "@maple/views/kit/Field"
import { FormDialog } from "@maple/views/kit/FormDialog"
import { Icon } from "@maple/views/kit/Icon"
import { MultiSegmentedSelect, SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { optionsOf, type SelectEntry } from "@maple/views/kit/Select"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { VStack } from "@maple/views/kit/Stack"
import { Textarea } from "@maple/views/kit/Textarea"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AdminOnlyNote } from "../../../kit/SettingsSection"
import { normalizeDomain } from "../domains/model"
import {
	type ConnectionDraft,
	type DraftField,
	documentOf,
	draftProblem,
	editDraft,
	requestOf,
	SsoTabMessage as Msg,
	verifiedDomains,
} from "./model"
import { ADD_ON_PRICE, type H, PROVIDER_ENTRIES, PROVIDER_LABELS, SelectControl, type SsoCtx } from "./view"

/** A control's state: filled once it holds text, dirty once it differs from where it started. */
const stateOf = (value: string, initial = ""): FieldState => ({
	isInvalid: false,
	isDirty: value !== initial,
	isFilled: value !== "",
	isFocused: false,
	isTouched: false,
})

const DOMAIN_IDS: FieldIds = { control: "sso-domain", label: "sso-domain-label", error: "sso-domain-error" }

const AddDomainDialog = (ctx: SsoCtx, h: H) => {
	const state = stateOf(ctx.model.domainDraft)
	return FormDialog(h, {
		id: "sso-domain-add",
		open: ctx.model.isAddDomainOpen,
		onClose: Msg.ClosedAddDomain(),
		title: "Add domain",
		description: "Next you'll publish a TXT record on it to prove your team owns it.",
		onSubmit: Msg.SubmittedAddDomain(),
		submitLabel: "Add domain",
		isPending: ctx.model.pending === "addDomain",
		isSubmitDisabled: normalizeDomain(ctx.model.domainDraft) === "",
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

const draftIds = (key: DraftField): FieldIds => ({
	control: `sso-draft-${key}`,
	label: `sso-draft-${key}-label`,
	error: `sso-draft-${key}-error`,
	description: `sso-draft-${key}-hint`,
})

type DraftInputs = Readonly<{ draft: ConnectionDraft; initial: ConnectionDraft["fields"] }>

const DraftInput = (
	h: H,
	inputs: DraftInputs,
	key: DraftField,
	label: string,
	options: Readonly<{ placeholder?: string; hint?: string; isSecret?: boolean }> = {},
) => {
	const value = inputs.draft.fields[key] ?? ""
	const ids = draftIds(key)
	const state = stateOf(value, inputs.initial[key])
	return Field(h, { state }).children(
		FieldLabel(h, { ids, state }).children(label),
		FieldInput(h, { ids, state })
			.attrs({
				autocomplete: "off",
				type: options.isSecret === true ? "password" : undefined,
				placeholder: options.placeholder,
			})
			.value(value)
			.on("input", ({ value: next }) => Msg.ChangedDraftField({ field: key, value: next })),
		options.hint !== undefined && FieldDescription(h, { ids, state }).children(options.hint),
	)
}

const CertificateInput = (h: H, inputs: DraftInputs) => {
	const { draft } = inputs
	const value = draft.fields.certificate ?? ""
	const ids = draftIds("certificate")
	const state = stateOf(value, inputs.initial.certificate)
	return Field(h, { state }).children(
		FieldLabel(h, { ids, state }).children("Signing certificate"),
		Textarea(h, { id: ids.control, controlClassName: "font-mono text-base sm:text-xs" })
			.attrs({
				rows: "5",
				placeholder: "-----BEGIN CERTIFICATE-----",
				"aria-labelledby": ids.label,
				// The edit-mode hint below is the only description, so it is linked only when shown.
				"aria-describedby": draft.mode === "edit" ? ids.description : undefined,
			})
			.value(value)
			.on("input", ({ value: next }) => Msg.ChangedDraftField({ field: "certificate", value: next })),
		draft.mode === "edit" &&
			FieldDescription(h, { ids, state }).children("Leave empty to keep the current certificate."),
	)
}

const ProtocolFields = (h: H, inputs: DraftInputs) => {
	const { draft } = inputs
	if (ssoProtocolOf(draft.provider) === "oidc")
		return [
			DraftInput(h, inputs, "discoveryUrl", "Discovery URL", {
				placeholder: "https://idp.example.com/.well-known/openid-configuration",
			}),
			DraftInput(h, inputs, "clientId", "Client ID"),
			DraftInput(h, inputs, "clientSecret", "Client secret", {
				isSecret: true,
				...(draft.mode === "edit" && { hint: "Leave empty to keep the current secret." }),
			}),
		]
	return [
		VStack(h, { gap: "2", align: "stretch" }).children(
			FieldGroupLabel(h).children("SAML settings"),
			SegmentedSelect(h, {
				options: [
					{ value: "metadata", label: "Metadata URL" },
					{ value: "manual", label: "Enter manually" },
				],
				value: draft.samlMode,
				onChange: (mode) => Msg.PickedSamlMode({ mode }),
				ariaLabel: "How to configure SAML",
				size: "sm",
			}),
		),
		...(draft.samlMode === "metadata"
			? [
					DraftInput(h, inputs, "metadataUrl", "IdP metadata URL", {
						placeholder: "https://idp.example.com/metadata.xml",
					}),
				]
			: [
					DraftInput(h, inputs, "ssoUrl", "IdP SSO URL", {
						placeholder: "https://idp.example.com/sso",
					}),
					DraftInput(h, inputs, "entityId", "IdP entity ID"),
					CertificateInput(h, inputs),
				]),
	]
}

const ConnectionDialog = (ctx: SsoCtx, h: H, document: EnterpriseSsoDocument | null) => {
	const { draft } = ctx.model
	const verified = document === null ? [] : verifiedDomains(document)
	const isEdit = draft?.mode === "edit"
	const connection = document?.connection ?? null
	const reason = draft === null ? null : draftProblem(draft)
	return FormDialog(h, {
		id: "sso-connection",
		open: draft !== null,
		onClose: Msg.ClosedConnection(),
		title: isEdit ? "Edit identity provider" : "Connect identity provider",
		description:
			isEdit && document !== null && !document.ssoEntitled
				? "Without the single sign-on add-on you can replace the certificate, the IdP metadata or the client secret. Other changes need the add-on."
				: "Nobody signs in through it until you require SSO. Then everyone on the chosen domains must.",
		onSubmit: Msg.SubmittedConnection(),
		submitLabel: isEdit ? "Save" : "Connect",
		isPending: ctx.model.pending === "createConnection" || ctx.model.pending === "updateConnection",
		isSubmitDisabled: draft === null || Option.isNone(requestOf(draft)),
		// A disabled submit says why, so the admin knows what to fix.
		footerStart:
			reason === null ? undefined : Typography(h, { size: "xs", tone: "muted" }).children(reason),
		fields:
			draft === null
				? []
				: (() => {
						// An edit starts from the saved values: a field differs from those, not from empty.
						const inputs: DraftInputs = {
							draft,
							initial:
								isEdit && connection !== null
									? editDraft(connection).fields
									: {
											name: "",
											metadataUrl: "",
											ssoUrl: "",
											entityId: "",
											certificate: "",
											discoveryUrl: "",
											clientId: "",
											clientSecret: "",
										},
						}
						return [
							Field(h, { state: stateOf(draft.provider, draft.provider) }).children(
								FieldGroupLabel(h).attr("id", "sso-provider-label").children("Provider"),
								SelectControl(h, {
									key: "provider",
									value: draft.provider,
									label: PROVIDER_LABELS[draft.provider],
									entries: PROVIDER_ENTRIES,
									labelledBy: "sso-provider-label",
									isDisabled: isEdit,
									onChange: (value) => Msg.PickedProvider({ value }),
								}),
							),
							DraftInput(h, inputs, "name", "Name", { placeholder: "Okta" }),
							VStack(h, { gap: "2", align: "stretch" }).children(
								FieldGroupLabel(h).children("Domains"),
								verified.length === 0
									? AdminOnlyNote(h, ["Verify a domain before connecting."])
									: MultiSegmentedSelect(h, {
											options: Arr.map(verified, (domain) => ({
												value: domain,
												label: domain,
												ariaLabel: domain,
											})),
											value: draft.domains,
											onToggle: (domain) => Msg.ToggledDraftDomain({ domain }),
											ariaLabel: "Domains",
											size: "sm",
											className: "flex-wrap",
										}),
							),
							...ProtocolFields(h, inputs),
						]
					})(),
	})
}

const TokenDialog = (ctx: SsoCtx, h: H) => {
	const id = "sso-token"
	return Dialog(h, {
		key: id,
		props: { id, kind: "dialog", open: ctx.model.issuedToken !== null, hasTrigger: false },
		onEmit: (event) => (event._tag === "RequestedClose" ? Msg.ClosedToken() : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog)?.children(
				DialogHeader(h, "dialog").children(
					DialogTitle(h, "dialog", id).children("SCIM token"),
					DialogDescription(h, "dialog", id).children(
						"Paste this token into your identity provider's SCIM settings with the endpoint URL.",
					),
				),
				DialogPanel(h, "dialog", id).children(
					VStack(h, { gap: "3", align: "stretch" }).children(
						CopyableField(h, {
							id: "sso-scim-token",
							label: "Token",
							value: ctx.model.issuedToken ?? "",
							copyLabel: "SCIM token",
						}),
						Alert(h, { variant: "warn", size: "sm", role: "status" }).children(
							Icon(h, "AlertWarningIcon"),
							AlertDescription(h).children(
								"You will not see this token again. Roll it to get a new one if you lose it.",
							),
						),
					),
				),
				DialogFooter(h, "dialog").children(Button(h, {}, ["Done"]).on("click", Msg.ClosedToken())),
			) ?? h.text(""),
	})
}

const bypassEntries = (ctx: SsoCtx, document: EnterpriseSsoDocument): ReadonlyArray<SelectEntry> =>
	Arr.flatMap(
		AsyncResult.isSuccess(ctx.queries.members) ? ctx.queries.members.value : [],
		(member): ReadonlyArray<SelectEntry> =>
			// Any verified email can qualify, not just the one shown, so the API decides and says why.
			Arr.some(document.bypassUsers, (user) => user.userId === member.userId)
				? []
				: [
						{
							_tag: "Item",
							item: {
								value: member.userId,
								label:
									member.name === member.identifier
										? member.name
										: `${member.name} (${member.identifier})`,
							},
						},
					],
	)

const BypassDialog = (ctx: SsoCtx, h: H, document: EnterpriseSsoDocument | null) => {
	const entries = document === null ? [] : bypassEntries(ctx, document)
	const picked = Option.getOrNull(
		Arr.findFirst(optionsOf(entries), (option) => option.value === ctx.model.bypassPick),
	)
	const members = ctx.queries.members
	return FormDialog(h, {
		id: "sso-bypass-add",
		open: ctx.model.isBypassOpen,
		onClose: Msg.ClosedBypass(),
		title: "Add break-glass member",
		description:
			"Pick a member with an email on the SSO domains who can sign in with an email code if the identity provider is down.",
		onSubmit: Msg.SubmittedBypass(),
		submitLabel: "Add member",
		isPending: ctx.model.pending === "addBypass",
		isSubmitDisabled: picked === null,
		fields: [
			VStack(h, { gap: "2", align: "stretch" }).children(
				FieldGroupLabel(h).attr("id", "sso-bypass-label").children("Member"),
				// A retry in flight shows the skeleton, not the last failure.
				AsyncResult.isFailure(members) && !members.waiting
					? AdminOnlyNote(h, ["Couldn't load members. Close this and try again."])
					: AsyncResult.isSuccess(members)
						? entries.length === 0
							? AdminOnlyNote(h, ["Every member already has break-glass access."])
							: SelectControl(h, {
									key: "bypass",
									value: ctx.model.bypassPick ?? "",
									label: picked?.label ?? "Pick a member",
									entries,
									labelledBy: "sso-bypass-label",
									onChange: (value) => Msg.PickedBypass({ value }),
								})
						: Skeleton(h, { className: "h-8 w-full" }),
			),
		],
	})
}

export const SsoDialogs = (ctx: SsoCtx, h: H) => {
	const { model } = ctx
	const document = documentOf(ctx.queries)
	const connection = document?.connection ?? null
	const isDomainInUse =
		model.removingDomain !== null && (connection?.domains ?? []).includes(model.removingDomain)
	// A provider needs a domain, and cannot be edited without the plan: only removing it frees this one.
	const mustRemoveProvider = connection?.domains.length === 1 || document?.ssoEntitled === false
	return [
		AddDomainDialog(ctx, h),
		ConfirmDialog(h, {
			id: "sso-domain-remove",
			open: model.isRemoveDomainOpen,
			onClose: Msg.ClosedRemoveDomain(),
			title: `Remove ${model.removingDomain ?? "domain"}?`,
			description: isDomainInUse
				? mustRemoveProvider
					? "Your identity provider uses this domain. Remove the provider first, which also stops SCIM provisioning."
					: "Your identity provider uses this domain. Edit the provider and take it off there first."
				: "Your identity provider doesn't use this domain, so nobody's sign-in changes.",
			confirmLabel: "Remove domain",
			isConfirmDisabled: isDomainInUse,
			isPending: model.pending === "removeDomain",
			onConfirm: Msg.ClickedConfirmRemoveDomain(),
		}),
		ConnectionDialog(ctx, h, document),
		ConfirmDialog(h, {
			id: "sso-enforce",
			open: model.isEnforceOpen,
			onClose: Msg.ClosedEnforce(),
			title: "Require SSO?",
			description: [
				`Everyone with an email on ${Arr.join(connection?.domains ?? [], ", ")} must sign in through ${connection?.name ?? "your identity provider"}. Passwords and other sign-in methods stop working for them.`,
				...(document !== null && document.bypassUsers.length === 0
					? [
							" Add a break-glass member first, so you keep access if the identity provider is down.",
						]
					: []),
			],
			confirmLabel: "Require SSO",
			tone: "default",
			isPending: model.pending === "enforce",
			onConfirm: Msg.ClickedConfirmEnforce(),
		}),
		ConfirmDialog(h, {
			id: "sso-connection-remove",
			open: model.isRemoveConnectionOpen,
			onClose: Msg.ClosedRemoveConnection(),
			title: "Remove identity provider?",
			description:
				"Members go back to signing in with their own email and password. SCIM provisioning stops too.",
			confirmLabel: "Remove provider",
			isPending: model.pending === "deleteConnection",
			onConfirm: Msg.ClickedConfirmRemoveConnection(),
		}),
		BypassDialog(ctx, h, document),
		ConfirmDialog(h, {
			id: "sso-bypass-remove",
			open: model.isRemoveBypassOpen,
			onClose: Msg.ClosedRemoveBypass(),
			title: "Remove break-glass access?",
			description:
				"This member will have to sign in through the identity provider when SSO is required.",
			confirmLabel: "Remove access",
			isPending: model.pending === "removeBypass",
			onConfirm: Msg.ClickedConfirmRemoveBypass(),
		}),
		ConfirmDialog(h, {
			id: "sso-token-rotate",
			open: model.isRotateOpen,
			onClose: Msg.ClosedRotate(),
			title: "Roll the SCIM token?",
			description:
				"The current token keeps working for a short grace period, then stops. Paste the new one into your identity provider before then.",
			confirmLabel: "Roll token",
			isPending: model.pending === "rotateToken",
			onConfirm: Msg.ClickedConfirmRotate(),
		}),
		TokenDialog(ctx, h),
		ConfirmDialog(h, {
			id: "sso-add-on",
			open: model.isAddOnOpen,
			onClose: Msg.ClosedAddOn(),
			tone: "default",
			title:
				model.addOn === "scim"
					? `Add SCIM provisioning for ${ADD_ON_PRICE}?`
					: `Add single sign-on for ${ADD_ON_PRICE}?`,
			description:
				"If your organization has a payment method on file, the add-on is attached right away and billed with your plan. Otherwise you continue to checkout.",
			confirmLabel: "Add to plan",
			onConfirm: Msg.ClickedConfirmAddOn(),
			isPending: model.isAttachingAddOn,
		}),
		ConfirmDialog(h, {
			id: "sso-directory-remove",
			open: model.isRemoveDirectoryOpen,
			onClose: Msg.ClosedRemoveDirectory(),
			title: "Remove SCIM provisioning?",
			description:
				"Your identity provider stops adding and removing members. Members it already added keep their access.",
			confirmLabel: "Remove SCIM",
			isPending: model.pending === "deleteDirectory",
			onConfirm: Msg.ClickedConfirmRemoveDirectory(),
		}),
	]
}

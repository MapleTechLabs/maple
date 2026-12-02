// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Two-factor auth tab: enrol an authenticator app, its backup codes, and removing it. */
import { Command, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { CopyableField } from "@maple/views/kit/CopyableField"
import { CopyButton } from "@maple/views/kit/CopyButton"
import { Dialog } from "@maple/views/kit/Dialog"
import {
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogPanel,
	DialogPortal,
	DialogTitle,
} from "@maple/views/kit/DialogView"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import * as OtpField from "@maple/views/kit/OtpField"
import { QrCode } from "@maple/views/kit/QrCode"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Schema } from "effect"
import { REPLAY_BLOCK_CLASS } from "../../../../page/kit/replay-privacy"
import { AccountSectionSkeleton } from "../../../kit/AccountSkeleton"
import { SettingsSection, SettingsSections } from "../../../kit/SettingsSection"
import { StatusBadge } from "../../../kit/StatusBadge"
import { settledWith, withUser, withUserReverified } from "./clerk-write"
import { CodeField, editCode, initCode, isCodeComplete } from "./code-field"
import { AccountUserTag, failureToasts, ReadAccountUser, successToast, userOf } from "./shared"
import type { AccountUser } from "./user"

const CODE_ID = "account-totp-code"
const ENROLL_ID = "account-totp-enroll"

/** Enrollment: scan the `createTOTP()` key, type a code, then the backup codes `verifyTOTP()` returns, shown once. */
export const EnrollStep = Schema.Union([
	Schema.TaggedStruct("Scan", { uri: Schema.String, secret: Schema.String }),
	Schema.TaggedStruct("Verify", { uri: Schema.String, secret: Schema.String }),
	Schema.TaggedStruct("Codes", { codes: Schema.Array(Schema.String) }),
])
export type EnrollStep = typeof EnrollStep.Type

export const TwoFactorModel = Schema.Struct({
	isBusy: Schema.Boolean,
	isEnrollOpen: Schema.Boolean,
	/** What the dialog shows; kept through its exit animation. */
	enroll: Schema.NullOr(EnrollStep),
	code: OtpField.Model,
	isDisableOpen: Schema.Boolean,
})
export type TwoFactorModel = typeof TwoFactorModel.Type

export const TWO_FACTOR_ENTRY: TwoFactorModel = {
	isBusy: false,
	isEnrollOpen: false,
	enroll: null,
	code: initCode(CODE_ID),
	isDisableOpen: false,
}

export const TwoFactorMessage = UiSchema.TaggedEnum({
	ClickedSetUp: {},
	/** `null`: Clerk returned no setup key. */
	CreatedTotp: { totp: Schema.NullOr(Schema.Struct({ uri: Schema.String, secret: Schema.String })) },
	ClosedEnroll: {},
	ClickedContinue: {},
	ClickedBack: {},
	EditedCode: { edit: OtpField.OtpEdit },
	FocusedSlot: {},
	ClickedVerify: {},
	Verified: { codes: Schema.Array(Schema.String) },
	ClickedSavedCodes: {},
	ClickedRegenerate: {},
	Regenerated: { codes: Schema.Array(Schema.String) },
	ClickedRemove: {},
	ClosedDisable: {},
	ClickedConfirmRemove: {},
	Disabled: {},
	Failed: { error: Schema.String },
})
export type TwoFactorMessage = typeof TwoFactorMessage.Type
const Msg = TwoFactorMessage

const failed = (error: string) => Msg.Failed({ error })

export class CreateTotp extends Command.Service<CreateTotp>()("account/CreateTotp", { success: Msg }) {
	static readonly layer = this.toLayer(() =>
		withUserReverified("Couldn't start two-factor setup", (user) => user.createTOTP()).pipe(
			settledWith(
				(totp) =>
					Msg.CreatedTotp({
						totp:
							totp.uri === undefined ||
							totp.uri === "" ||
							totp.secret === undefined ||
							totp.secret === ""
								? null
								: { uri: totp.uri, secret: totp.secret },
					}),
				failed,
			),
		),
	)
}

/** Backup codes come with the first second factor and are shown exactly once. */
export class VerifyTotp extends Command.Service<VerifyTotp>()("account/VerifyTotp", {
	args: { code: Schema.String },
	success: Msg,
	invalidates: () => [AccountUserTag],
}) {
	static readonly layer = this.toLayer(({ code }) =>
		withUser("That code did not match", (user) => user.verifyTOTP({ code })).pipe(
			settledWith((result) => Msg.Verified({ codes: result.backupCodes ?? [] }), failed),
		),
	)
}

export class CreateBackupCodes extends Command.Service<CreateBackupCodes>()("account/CreateBackupCodes", {
	success: Msg,
	invalidates: () => [AccountUserTag],
}) {
	static readonly layer = this.toLayer(() =>
		withUserReverified("Couldn't generate backup codes", (user) => user.createBackupCode()).pipe(
			settledWith((result) => Msg.Regenerated({ codes: result.codes }), failed),
		),
	)
}

export class DisableTotp extends Command.Service<DisableTotp>()("account/DisableTotp", {
	success: Msg,
	invalidates: () => [AccountUserTag],
}) {
	static readonly layer = this.toLayer(() =>
		withUserReverified("Couldn't disable two-factor authentication", (user) => user.disableTOTP()).pipe(
			settledWith(() => Msg.Disabled(), failed),
		),
	)
}

export const TwoFactorTabDef = Html.component({
	name: "AccountTwoFactorTab",
	props: Schema.Struct({}),
	model: TwoFactorModel,
	message: Msg,
	queries: { user: { query: ReadAccountUser, args: () => ({}) } },
})

type H = Html.H<TwoFactorMessage>
type Impl = Parameters<typeof TwoFactorTabDef.make>[0]
type Dollar = Parameters<Extract<Impl["update"], { readonly ClickedVerify: unknown }>["ClickedVerify"]>[0]

const AuthenticatorSection = (h: H, model: TwoFactorModel, user: AccountUser) =>
	SettingsSection(
		h,
		{
			id: "account-totp",
			title: "Authenticator app",
			description: [
				"Require a six-digit code from an authenticator app (1Password, Authy, Google Authenticator) in addition to your password when you sign in.",
			],
			actions: user.totpEnabled
				? Badge(h, { variant: "outline", className: "gap-1" }).children(
						Icon(h, "CircleCheckIcon", { size: 12 }),
						"Enabled",
					)
				: Badge(h, { variant: "meta" }).children("Not set up"),
		},
		[
			user.totpEnabled
				? HStack(h, { gap: "4", justify: "between" }).children(
						Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
							"Your authenticator app is registered for this account.",
						),
						Button(h, { variant: "outline", size: "sm", isDisabled: model.isBusy }, [
							"Remove",
						]).on("click", Msg.ClickedRemove()),
					)
				: Button(h, { size: "sm", className: "self-start", isLoading: model.isBusy }, [
						Icon(h, "ShieldIcon").attr("data-icon", "inline-start"),
						"Set up authenticator",
					]).on("click", Msg.ClickedSetUp()),
		],
	)

const BackupSection = (h: H, model: TwoFactorModel, user: AccountUser) =>
	user.totpEnabled
		? [
				SettingsSection(
					h,
					{
						id: "account-backup-codes",
						title: "Backup codes",
						description: [
							"Single-use codes for signing in when you cannot reach your authenticator. Generating a new set invalidates the old one.",
						],
						...(user.backupCodeEnabled && { actions: StatusBadge(h, "active") }),
					},
					[
						Button(
							h,
							{
								variant: "outline",
								size: "sm",
								className: "self-start",
								isLoading: model.isBusy,
							},
							[user.backupCodeEnabled ? "Regenerate codes" : "Generate codes"],
						).on("click", Msg.ClickedRegenerate()),
					],
				),
			]
		: []

const Header = (h: H, title: string, description: string) =>
	DialogHeader(h, "dialog").children(
		DialogTitle(h, "dialog", ENROLL_ID).children(title),
		DialogDescription(h, "dialog", ENROLL_ID).children(description),
	)

const StepContent = (h: H, model: TwoFactorModel, step: EnrollStep) => {
	switch (step._tag) {
		case "Scan":
			return [
				Header(
					h,
					"Scan this code",
					"Open your authenticator app and scan the code, or enter the setup key by hand.",
				),
				DialogPanel(h, "dialog", ENROLL_ID).children(
					VStack(h, { gap: "4", align: "center" }).children(
						h.div.class("rounded-md border border-border bg-background p-3").children(
							QrCode(h, {
								value: step.uri,
								label: "Two-factor setup QR code",
								className: "size-44",
							}),
						),
						h.div.class("w-full").children(
							CopyableField(h, {
								id: "account-totp-secret",
								value: step.secret,
								label: "Setup key",
								copyLabel: "Setup key",
							}),
						),
					),
				),
				DialogFooter(h, "dialog").children(
					Button(h, { variant: "outline" }, ["Cancel"]).on("click", Msg.ClosedEnroll()),
					Button(h, {}, ["Continue"]).on("click", Msg.ClickedContinue()),
				),
			]
		case "Verify":
			return [
				Header(h, "Enter the code", "Type the six-digit code your authenticator app is showing now."),
				DialogPanel(h, "dialog", ENROLL_ID).children(
					CodeField(h, {
						model: model.code,
						label: "Authenticator code",
						onEdit: (edit) => Msg.EditedCode({ edit }),
					}),
				),
				DialogFooter(h, "dialog").children(
					Button(h, { variant: "outline", isDisabled: model.isBusy }, ["Back"]).on(
						"click",
						Msg.ClickedBack(),
					),
					Button(
						h,
						{ isLoading: model.isBusy, isDisabled: OtpField.valueOf(model.code).length < 6 },
						["Verify"],
					).on("click", Msg.ClickedVerify()),
				),
			]
		case "Codes":
			return [
				Header(
					h,
					"Save your backup codes",
					"Each code works once. This is the only time they are shown, so store them somewhere safe before closing.",
				),
				DialogPanel(h, "dialog", ENROLL_ID).children(
					h.div
						.class(
							"grid grid-cols-2 gap-1.5 rounded-md border border-border bg-surface-sunken p-3 font-mono text-xs",
						)
						.children(Arr.map(step.codes, (code) => h.span.key(code).children(code))),
				),
				DialogFooter(h, "dialog").children(
					CopyButton(h, {
						key: `account-totp-codes-${Arr.join(step.codes, "-")}`,
						props: {
							value: Arr.join(step.codes, "\n"),
							label: "Backup codes",
							idleLabel: "Copy all",
							variant: "outline",
						},
					}),
					Button(h, {}, ["I saved them"]).on("click", Msg.ClickedSavedCodes()),
				),
			]
	}
}

/** Every step shows a secret in plain text, and the dashboard records itself: the dialog is blocked. */
const EnrollDialog = (h: H, model: TwoFactorModel) =>
	Dialog(h, {
		key: ENROLL_ID,
		props: { id: ENROLL_ID, kind: "dialog", open: model.isEnrollOpen, hasTrigger: false },
		onEmit: (event) => (event._tag === "RequestedClose" ? Msg.ClosedEnroll() : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, { className: REPLAY_BLOCK_CLASS })?.children(
				...(model.enroll === null ? [] : StepContent(h, model, model.enroll)),
			) ?? h.text(""),
	})

const Loaded = (h: H, model: TwoFactorModel, user: AccountUser) =>
	SettingsSections(h, [
		AuthenticatorSection(h, model, user),
		...BackupSection(h, model, user),
		EnrollDialog(h, model),
		ConfirmDialog(h, {
			id: "account-totp-disable",
			open: model.isDisableOpen,
			onClose: Msg.ClosedDisable(),
			title: "Remove two-factor authentication?",
			description:
				"Your account will be protected by your password alone, and your backup codes stop working.",
			confirmLabel: "Remove two-factor",
			isPending: model.isBusy,
			onConfirm: Msg.ClickedConfirmRemove(),
		}),
	])

const verify = ($: Dollar, code: OtpField.Model) =>
	$.model.enroll?._tag !== "Verify" || OtpField.valueOf(code).length < 6 || $.model.isBusy
		? $.evolve({ code })
		: $.evolve({ code, isBusy: true }).run(VerifyTotp.make({ code: OtpField.valueOf(code) }))

const showCodes = ($: Dollar, codes: ReadonlyArray<string>) =>
	$.evolve({ isBusy: false, enroll: { _tag: "Codes", codes }, isEnrollOpen: true })

export const twoFactorTabImpl: Impl = {
	init: ($) => $.set(TWO_FACTOR_ENTRY),
	update: {
		ClickedSetUp: ($) => ($.model.isBusy ? $.model : $.evolve({ isBusy: true }).run(CreateTotp.make({}))),
		CreatedTotp: ($, { totp }) =>
			totp === null
				? $.evolve({ isBusy: false }).run(...failureToasts("Clerk did not return a setup key"))
				: $.evolve({
						isBusy: false,
						enroll: { _tag: "Scan", ...totp },
						code: initCode(CODE_ID),
						isEnrollOpen: true,
					}),
		ClosedEnroll: ($) => $.evolve({ isEnrollOpen: false }),
		ClickedContinue: ($) =>
			$.model.enroll?._tag === "Scan"
				? $.evolve({ enroll: { ...$.model.enroll, _tag: "Verify" }, code: initCode(CODE_ID) })
				: $.model,
		ClickedBack: ($) =>
			$.model.enroll?._tag === "Verify" && !$.model.isBusy
				? $.evolve({ enroll: { ...$.model.enroll, _tag: "Scan" } })
				: $.model,
		// The sixth digit submits.
		EditedCode: ($, { edit }) => {
			const step = editCode($.model.code, edit, Msg.FocusedSlot())
			return !isCodeComplete($.model.code) && isCodeComplete(step.model)
				? verify($, step.model).run(...step.commands)
				: $.evolve({ code: step.model }).run(...step.commands)
		},
		FocusedSlot: ($) => $.model,
		ClickedVerify: ($) => verify($, $.model.code),
		// No codes (backup codes off for the instance): close out instead of an empty list.
		Verified: ($, { codes }) =>
			(codes.length > 0 ? showCodes($, codes) : $.evolve({ isBusy: false, isEnrollOpen: false })).run(
				successToast("Two-factor authentication enabled"),
			),
		ClickedSavedCodes: ($) => $.evolve({ isEnrollOpen: false }),
		ClickedRegenerate: ($) =>
			$.model.isBusy ? $.model : $.evolve({ isBusy: true }).run(CreateBackupCodes.make({})),
		Regenerated: ($, { codes }) => showCodes($, codes).run(successToast("New backup codes generated")),
		ClickedRemove: ($) => $.evolve({ isDisableOpen: true }),
		ClosedDisable: ($) => ($.model.isBusy ? $.model : $.evolve({ isDisableOpen: false })),
		ClickedConfirmRemove: ($) =>
			$.model.isBusy ? $.model : $.evolve({ isBusy: true }).run(DisableTotp.make({})),
		Disabled: ($) =>
			$.evolve({ isBusy: false, isDisableOpen: false }).run(
				successToast("Two-factor authentication disabled"),
			),
		Failed: ($, { error }) => $.evolve({ isBusy: false }).run(...failureToasts(error)),
	},
	view: (h, model) => {
		const user = userOf(h.queries)
		return user === null ? AccountSectionSkeleton(h) : Loaded(h, model, user)
	},
}

export const TwoFactorTab = TwoFactorTabDef.make(twoFactorTabImpl)

export const twoFactorTabLayers = [
	CreateTotp.layer,
	VerifyTotp.layer,
	CreateBackupCodes.layer,
	DisableTotp.layer,
] as const

// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/cli-login`'s card, drawn from its Model as `page/onboarding/cli-login-view`. */
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Label } from "@maple/views/kit/Label"
import * as OtpField from "@maple/views/kit/OtpField"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Schema } from "effect"
import { CODE_FIELD_ID, CODE_LABEL_ID } from "../../../../page/onboarding/cli-login"
import { apiPublicUrl } from "../../../../platform/api-base-url"
import { currentRegion, MAPLE_REGION_LABELS, type MapleRegion } from "../../../../platform/region"
import { AuthDescription, AuthLayout, AuthTitle } from "../../../kit/AuthLayout"
import { type Workspace, WorkspaceView } from "../workspace"
import { CliLoginMessage, CliLoginState, type DeviceInfo } from "./messages"

export const CliLoginModel = Schema.Struct({
	state: CliLoginState,
	otp: OtpField.Model,
	/** The code the in-flight inspection is for; another answer is stale. */
	pendingCode: Schema.NullOr(Schema.String),
})
export type CliLoginModel = typeof CliLoginModel.Type

type H = Html.H<CliLoginMessage>

const SLOTS = [0, 1, 2, 3, 4, 5, 6, 7] as const

const Entry = (h: H, model: CliLoginModel) => {
	const config: OtpField.OtpFieldConfig<CliLoginMessage> = {
		model: model.otp,
		onEdit: (edit) => CliLoginMessage.EditedCode({ edit }),
		labelledBy: CODE_LABEL_ID,
		isInvalid: model.state._tag === "Failed",
		size: "lg",
	}
	const slot = (index: number) =>
		index === 0
			? OtpField.OtpFieldInput(h, config, index)
			: OtpField.OtpFieldInput(h, config, index).attr("aria-label", `Character ${index + 1} of 8`)
	return h.div
		.class("space-y-3")
		.children(
			h.div
				.class("space-y-1.5")
				.children(
					Label(h).attrs({ for: CODE_FIELD_ID, id: CODE_LABEL_ID }).children("One-time code"),
					...OtpField.OtpField(h, config, [
						slot(SLOTS[0]),
						slot(SLOTS[1]),
						slot(SLOTS[2]),
						slot(SLOTS[3]),
						OtpField.OtpFieldSeparator(h),
						slot(SLOTS[4]),
						slot(SLOTS[5]),
						slot(SLOTS[6]),
						slot(SLOTS[7]),
					]),
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						"Enter the eight-character code shown in your terminal.",
					),
				),
			model.state._tag === "Failed" &&
				Typography(h, { size: "sm", tone: "destructive", as: "p" })
					.attr("role", "alert")
					.children(model.state.message),
		)
}

const Ready = (h: H, info: DeviceInfo, workspace: Workspace) =>
	h.div
		.class("space-y-4")
		.children(
			h.div
				.class("space-y-1 border border-border bg-surface-sunken p-3")
				.children(
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children("Requesting device"),
					h.p
						.attrs({
							class: "line-clamp-2 font-medium [overflow-wrap:anywhere]",
							title: info.deviceName,
						})
						.children(info.deviceName),
					Typography(h, { size: "sm", tone: "muted", mono: true, as: "p" }).children(info.userCode),
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						"Expires at ",
						info.expiresAtLabel,
					),
				),
			WorkspaceView(h, workspace),
			Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
				"The CLI will receive a revocable credential with your current workspace role.",
			),
			HStack(h, { gap: "2", align: "stretch" }).children(
				Button(h, { variant: "outline", className: "flex-1" }, ["Deny"]).on(
					"click",
					CliLoginMessage.ClickedDecision({ action: "deny" }),
				),
				Button(h, { className: "flex-1" }, ["Approve"]).on(
					"click",
					CliLoginMessage.ClickedDecision({ action: "approve" }),
				),
			),
		)

const Outcome = (h: H, title: string, detail: string) =>
	h.div
		.attrs({ class: "py-6 text-center", role: "status" })
		.children(
			Typography(h, { weight: "medium", as: "p" }).children(title),
			h.p.class("mt-1 text-sm text-muted-foreground").children(detail),
		)

/** A code from another region: approving it here cannot work, so say where it came from. */
const OtherRegion = (h: H, region: MapleRegion) => {
	const issuer = MAPLE_REGION_LABELS[region].short
	const here = MAPLE_REGION_LABELS[currentRegion].short
	return h.div
		.attrs({ class: "space-y-4", role: "status" })
		.children(
			h.div
				.class("space-y-1")
				.children(
					Typography(h, { weight: "medium", as: "p" }).children(
						`This code is from the ${issuer} region`,
					),
					Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
						`Your terminal signed in to Maple's ${issuer} region, and this is the ${here} dashboard. `,
						"Each region keeps its own accounts and data, so start the login again against this region:",
					),
				),
			h.div
				.class("border border-border bg-surface-sunken p-3")
				.children(
					Typography(h, {
						size: "sm",
						mono: true,
						as: "p",
						className: "[overflow-wrap:anywhere]",
					}).children(`maple auth login --api-url ${apiPublicUrl}`),
				),
		)
}

const StateView = (h: H, model: CliLoginModel, workspace: Workspace) =>
	CliLoginState.match(model.state, {
		Entry: () => Entry(h, model),
		Failed: () => Entry(h, model),
		Loading: () =>
			h.p
				.attrs({ role: "status", class: "py-8 text-center text-sm text-muted-foreground" })
				.children("Checking authorization…"),
		Ready: ({ info }) => Ready(h, info, workspace),
		Approved: () =>
			Outcome(h, "CLI access approved", "You can close this tab and return to your terminal."),
		Denied: () => Outcome(h, "CLI access denied", "No credential was created."),
		OtherRegion: ({ region }) => OtherRegion(h, region),
	})

/** The card for a Model and the session's workspace. */
export const CliLoginView = (h: H, model: CliLoginModel, workspace: Workspace) =>
	AuthLayout(h, "max-w-md", [
		h.div
			.class("space-y-5")
			.children(
				h.div(
					AuthTitle(h, ["Authorize Maple CLI"]),
					AuthDescription(h, ["Approve a terminal session without copying an API key."]),
				),
				StateView(h, model, workspace),
			),
	])

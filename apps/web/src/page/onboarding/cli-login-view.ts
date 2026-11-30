import type { Html, HtmlBuilder } from "foldkit/html"
import { button } from "@maple/views/ui/button"
import { label } from "@maple/views/ui/label"
import * as OtpField from "@maple/views/ui/otp-field"
import { authDescription, authLayout, authTitle } from "./auth-layout"
import { CODE_FIELD_ID, CODE_LABEL_ID, Message, type Model, type DeviceInfo } from "./cli-login"
import { typography } from "@maple/views/ui/typography"
import { hstack } from "@maple/views/ui/stack"
import { apiPublicUrl } from "../../platform/api-base-url"
import { currentRegion, MAPLE_REGION_LABELS, type MapleRegion } from "../../platform/region"

type H = HtmlBuilder<Message>

const otpConfig = (model: Model): OtpField.OtpFieldViewConfig<Message> => ({
	model: model.otp,
	toParentMessage: (message) => Message.GotOtpMessage({ message }),
	labelledBy: CODE_LABEL_ID,
	isInvalid: model.state._tag === "Failed",
	size: "lg",
})

const entry = (h: H, model: Model): Html => {
	const config = otpConfig(model)
	const slot = (index: number) =>
		OtpField.otpFieldInput(
			h,
			config,
			index,
			undefined,
			index === 0 ? [] : [h.AriaLabel(`Character ${index + 1} of 8`)],
		)
	return h.div(
		[h.Class("space-y-3")],
		[
			h.div(
				[h.Class("space-y-1.5")],
				[
					label(h, { attributes: [h.For(CODE_FIELD_ID), h.Id(CODE_LABEL_ID)] }, ["One-time code"]),
					...OtpField.otpField(h, config, [
						slot(0),
						slot(1),
						slot(2),
						slot(3),
						OtpField.otpFieldSeparator(h),
						slot(4),
						slot(5),
						slot(6),
						slot(7),
					]),
					typography(h, { size: "xs", tone: "muted", as: "p" }, [
						"Enter the eight-character code shown in your terminal.",
					]),
				],
			),
			...(model.state._tag === "Failed"
				? [
						typography(
							h,
							{ size: "sm", tone: "destructive", as: "p", attributes: [h.Role("alert")] },
							[model.state.message],
						),
					]
				: []),
		],
	)
}

const ready = (h: H, info: DeviceInfo, workspace: Html): Html =>
	h.div(
		[h.Class("space-y-4")],
		[
			h.div(
				[h.Class("space-y-1 border border-border bg-surface-sunken p-3")],
				[
					typography(h, { size: "xs", tone: "muted", as: "p" }, ["Requesting device"]),
					h.p(
						[
							h.Class("line-clamp-2 font-medium [overflow-wrap:anywhere]"),
							h.Title(info.deviceName),
						],
						[info.deviceName],
					),
					typography(h, { size: "sm", tone: "muted", mono: true, as: "p" }, [info.userCode]),
					typography(h, { size: "xs", tone: "muted", as: "p" }, [
						"Expires at ",
						info.expiresAtLabel,
					]),
				],
			),
			workspace,
			typography(h, { size: "sm", tone: "muted", as: "p" }, [
				"The CLI will receive a revocable credential with your current workspace role.",
			]),
			hstack(h, { gap: "2", align: "stretch" }, [
				button(
					h,
					{
						variant: "outline",
						className: "flex-1",
						attributes: [h.OnClick(Message.ClickedDecision({ action: "deny" }))],
					},
					["Deny"],
				),
				button(
					h,
					{
						className: "flex-1",
						attributes: [h.OnClick(Message.ClickedDecision({ action: "approve" }))],
					},
					["Approve"],
				),
			]),
		],
	)

const outcome = (h: H, title: string, detail: string): Html =>
	h.div(
		[h.Class("py-6 text-center"), h.Role("status")],
		[
			typography(h, { weight: "medium", as: "p" }, [title]),
			h.p([h.Class("mt-1 text-sm text-muted-foreground")], [detail]),
		],
	)

/** A code from another region: approving it here cannot work, so say where it came from. */
const otherRegion = (h: H, region: MapleRegion): Html => {
	const issuer = MAPLE_REGION_LABELS[region].short
	const here = MAPLE_REGION_LABELS[currentRegion].short
	return h.div(
		[h.Class("space-y-4"), h.Role("status")],
		[
			h.div(
				[h.Class("space-y-1")],
				[
					typography(h, { weight: "medium", as: "p" }, [`This code is from the ${issuer} region`]),
					typography(h, { size: "sm", tone: "muted", as: "p" }, [
						`Your terminal signed in to Maple's ${issuer} region, and this is the ${here} dashboard. `,
						"Each region keeps its own accounts and data, so start the login again against this region:",
					]),
				],
			),
			h.div(
				[h.Class("border border-border bg-surface-sunken p-3")],
				[
					typography(
						h,
						{ size: "sm", mono: true, as: "p", className: "[overflow-wrap:anywhere]" },
						[`maple auth login --api-url ${apiPublicUrl}`],
					),
				],
			),
		],
	)
}

const stateView = (h: H, model: Model, workspace: Html): ReadonlyArray<Html> => {
	switch (model.state._tag) {
		case "Entry":
		case "Failed":
			return [entry(h, model)]
		case "Loading":
			return [
				h.p(
					[h.Role("status"), h.Class("py-8 text-center text-sm text-muted-foreground")],
					["Checking authorization…"],
				),
			]
		case "Ready":
			return [ready(h, model.state.info, workspace)]
		case "Approved":
			return [outcome(h, "CLI access approved", "You can close this tab and return to your terminal.")]
		case "Denied":
			return [outcome(h, "CLI access denied", "No credential was created.")]
		case "OtherRegion":
			return [otherRegion(h, model.state.region)]
	}
}

export const view = (h: H, model: Model, workspace: Html): Html =>
	authLayout(h, "max-w-md", [
		h.div(
			[h.Class("space-y-5")],
			[
				h.div(
					[],
					[
						authTitle(h, ["Authorize Maple CLI"]),
						authDescription(h, ["Approve a terminal session without copying an API key."]),
					],
				),
				...stateView(h, model, workspace),
			],
		),
	])

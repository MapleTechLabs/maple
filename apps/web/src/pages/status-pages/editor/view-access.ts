/**
 * Basic settings > Who can view: public, behind a password, or members only, and the password form
 * visitors meet. A pick and a typed password wait for the save bar.
 */
import type { StatusPageVisibility } from "@maple/domain"
import type { V2StatusPage } from "@maple/domain/http/v2"
import { renderAccessPage } from "@maple/status-page"
import { cn } from "@maple/ui/lib/utils"
import { failureMessage } from "@maple/views/data/load-failure"
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { ChoiceCard } from "@maple/views/kit/ChoiceCard"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option } from "effect"
import { denialReason } from "../../../kit/session-grants"
import type { SettingsForm } from "../model/shared/form"
import { SaveBar } from "../../../kit/SaveBar"
import { AdminOnlyNote, SettingsSection } from "../../../kit/SettingsSection"
import { FragmentFrame, OnYourPage } from "../preview-view"
import { TextField } from "../shared/Fields"
import {
	accessIssue,
	blockedReason,
	draftVisibility,
	isAccessDirty,
	isPasswordLeft,
	passwordIssue,
	removesPassword,
} from "./access"
import { EditorMessage as Msg } from "./messages"
import { canChangeAccess, canManage, type Ctx } from "./reads"
import type { H } from "./view"
import { draftSnapshot } from "./view-canvas"
import { AddressBlock } from "./view-live"

const VISIBILITIES: ReadonlyArray<{
	readonly value: StatusPageVisibility
	readonly title: string
	readonly icon: IconName
	readonly description: string
}> = [
	{
		value: "public",
		title: "Public",
		icon: "GlobeIcon",
		description: "Anyone with the address sees the page, its feeds and its badge.",
	},
	{
		value: "password",
		title: "Password-protected",
		icon: "KeyIcon",
		description:
			"Visitors enter the page password first. No feeds or subscribe options, and search engines leave it out.",
	},
	{
		value: "internal",
		title: "Internal",
		icon: "ShieldIcon",
		description:
			"Only members of this organization, signed in to Maple. Its address and custom domain answer not found.",
	},
]

/** A visibility change saves the page itself, so it needs `status_pages:edit` beside `status_pages:access`. */
const canPickVisibility = (c: Ctx): boolean => canChangeAccess(c) && canManage(c)

const VisibilityChoice = (h: H, c: Ctx, page: V2StatusPage, option: (typeof VISIBILITIES)[number]) => {
	const blocked = blockedReason(c, page, option.value)
	const isPicked = draftVisibility(c, page) === option.value
	return ChoiceCard(
		h,
		{
			type: "radio",
			name: "status-page-visibility",
			label: option.title,
			isChecked: isPicked,
			isDisabled: !canPickVisibility(c) || c.model.accessAction !== null || blocked !== null,
			onChange: Msg.PickedVisibility({ visibility: option.value }),
			className: "flex-col gap-1 p-3",
		},
		[
			Icon(h, option.icon, {
				size: 16,
				className: cn("mb-1", isPicked ? "text-primary" : "text-muted-foreground"),
			}),
			Typography(h, { size: "sm", weight: "medium" }).children(option.title),
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(option.description),
			blocked !== null &&
				canPickVisibility(c) &&
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(blocked),
		],
	)
}

const PasswordField = (h: H, c: Ctx, page: V2StatusPage) =>
	TextField(h, {
		id: "status-page-password",
		label: "Password",
		type: "password",
		value: c.model.passwordDraft,
		placeholder: page.has_password ? "Leave empty to keep the current password" : undefined,
		error: c.model.passwordDraft === "" ? null : passwordIssue(c.model.passwordDraft),
		hint: "Visitors enter it once per browser, for 30 days. A new password signs everyone out.",
		isDisabled: c.model.accessAction !== null,
		onInput: (value) => Msg.ChangedPassword({ value }),
	})

/** What Save changes, or why it cannot. */
export const accessSaveContext = (c: Ctx, page: V2StatusPage): string => {
	const issue = accessIssue(c, page)
	if (issue !== null) return issue
	const picked = Arr.findFirst(VISIBILITIES, (option) => option.value === c.model.visibilityDraft)
	return Arr.join(
		[
			...Option.match(picked, { onNone: () => [], onSome: (option) => [option.title] }),
			...(c.model.passwordDraft === "" ? [] : ["New password"]),
			...(removesPassword(c, page) ? ["removes the page password"] : []),
		],
		", ",
	)
}

export const AccessSaveBar = (h: H, c: Ctx, page: V2StatusPage) =>
	SaveBar(h, {
		isDirty: isAccessDirty(c),
		isPending: c.model.accessAction !== null,
		context: accessSaveContext(c, page),
		onDiscard: Msg.ClickedDiscardAccess(),
		onSave: Msg.ClickedSaveAccess(),
		isSaveDisabled: accessIssue(c, page) !== null || c.model.accessAction !== null,
	})

export const AccessSection = (h: H, c: Ctx, page: V2StatusPage, form: SettingsForm) =>
	SettingsSection(
		h,
		{
			id: "status-page-settings-access",
			framed: false,
			title: "Who can view",
			description: ["Public, behind a password, or only for members of this organization."],
		},
		[
			VStack(h, { gap: "4" }).children(
				canChangeAccess(c)
					? !canManage(c) && AdminOnlyNote(h, [denialReason("status_pages:edit")])
					: AdminOnlyNote(h, [denialReason("status_pages:access")]),
				h.div
					.class("grid gap-2 sm:grid-cols-3")
					.attrs({ role: "radiogroup", "aria-label": "Who can view" })
					.children(Arr.map(VISIBILITIES, (option) => VisibilityChoice(h, c, page, option))),
				canChangeAccess(c) && draftVisibility(c, page) === "password" && PasswordField(h, c, page),
				AddressBlock(h, c, page),
				c.model.accessFailure !== null &&
					Alert(h, { variant: "crit", size: "sm" }).children(
						Icon(h, "CircleXmarkIcon"),
						AlertTitle(h).children(
							isPasswordLeft(c, page)
								? "Couldn't remove the old page password"
								: "Couldn't change who can view the page",
						),
						AlertDescription(h).children(failureMessage(c.model.accessFailure)),
						// Nothing is unsaved here, so there is no save bar to try again from.
						isPasswordLeft(c, page) &&
							AlertAction(h).children(
								Button(h, { size: "xs", variant: "outline" }, ["Try again"]).on(
									"click",
									Msg.ClickedSaveAccess(),
								),
							),
					),
				draftVisibility(c, page) === "password" &&
					OnYourPage(
						h,
						FragmentFrame(h, {
							title: "The password form visitors see first",
							document: renderAccessPage(draftSnapshot(c, page, form, "live"), undefined, {
								inDashboard: true,
							}),
							className: "h-96",
						}),
						"What visitors see",
					),
			),
		],
	)

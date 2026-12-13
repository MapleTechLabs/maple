// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Billing orgs: a member org's panel, the billing org's member list, and linking a standalone org. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { BillingAccount, BillingAccountOrg, BillingAccountOrgUsage } from "@maple/domain/http"
import { EMPTY_VALUE } from "@maple/ui/lib/format"
import { initialsFrom } from "@maple/ui/lib/initials"
import { formatDateInTimezone } from "@maple/ui/lib/timezone-format"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { AvatarFallback } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { SelectControl, selectOption } from "@maple/views/kit/SelectControl"
import { Panel } from "@maple/views/kit/Panel"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import { warmAvatarTone } from "@maple/views/kit/avatar-tone"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import { formatCount, formatUsage } from "../../../kit/billing/usage"
import { GatedControl } from "../../../kit/GatedControl"
import { SettingsSection } from "../../../kit/SettingsSection"
import {
	type BillingCtx,
	BillingTabMessage as Msg,
	canViewAccountUsage,
	failureOf,
	linkTargetOf,
	valueOf,
} from "./model"

type H = Html.H<Msg>

const nameOf = (org: Readonly<{ name: string | null }>): string =>
	org.name === null || Str.trim(org.name) === "" ? "Unnamed organization" : org.name

/** The org's logo over its initials on a warm tile keyed by the name. */
const OrgAvatar = (h: H, name: string, imageUrl: string | null, className = "size-8") =>
	AvatarFallback(
		h,
		{
			corners: "square",
			fill: "none",
			className: cn("shrink-0", className),
			fallbackClassName: cn("font-semibold", warmAvatarTone(name)),
			imageUrl: imageUrl ?? "",
			imageLabel: name,
			imageClassName: "object-cover",
		},
		initialsFrom(name),
	)

const Prose = (h: H, text: string) =>
	h.p.class(typographyClass({ size: "sm", tone: "muted", className: "font-prose" })).children(text)

/** A member org: who pays for it, and (admins) the way out. Plan, caps and invoices live there. */
export const MemberSection = (h: H, ctx: BillingCtx, account: BillingAccount) => {
	const payer = nameOf(account.billingOrg)
	return SettingsSection(h, { id: "settings-billing-account", title: "Billing account", padded: false }, [
		HStack(h, { gap: "4", align: "start", wrap: true, className: "p-4" }).children(
			OrgAvatar(h, payer, account.billingOrg.imageUrl, "size-10"),
			VStack(h, { gap: "1", shrink: true, grow: true }).children(
				Typography(h, { size: "sm", weight: "medium", as: "p" }).children(`Billed through ${payer}`),
				Prose(
					h,
					`This organization's usage counts toward ${payer}'s plan and appears on its invoice. Plan, payment and invoices are managed in ${payer}.`,
				),
			),
			GatedControl(h, ctx.props, "billing:manage", (isDisabled) => {
				const button = Button(h, { variant: "outline", size: "sm", isDisabled }, [
					`Stop billing through ${payer}`,
				])
				return isDisabled ? button : button.on("click", Msg.ClickedUnlink({ orgId: account.orgId }))
			}),
		),
	])
}

/** One org's volume, compact: bytes across signals, then sessions and events when there are any. */
const volumeLabel = (usage: BillingAccountOrgUsage): string =>
	Arr.join(
		[
			formatUsage(
				Num.sum(
					Num.sum(Num.sum(usage.logsGB, usage.tracesGB), usage.metricsGB),
					usage.profilesGB ?? 0,
				),
			),
			...(usage.browserSessions > 0 ? [`${formatCount(usage.browserSessions)} sessions`] : []),
			...(usage.productEvents > 0 ? [`${formatCount(usage.productEvents)} events`] : []),
		],
		" · ",
	)

const VolumeCell = (h: H, ctx: BillingCtx, member: BillingAccountOrg) => {
	if (failureOf(ctx.queries.accountUsage) !== null)
		return Typography(h, { size: "sm", tone: "muted" }).children(EMPTY_VALUE)
	const usage = valueOf(ctx.queries.accountUsage)
	return usage === null
		? Skeleton(h, { className: "h-3.5 w-20" })
		: Typography(h, { size: "sm", numeric: true }).children(
				Option.match(
					Arr.findFirst(usage.orgs, (org) => org.orgId === member.orgId),
					{ onNone: () => EMPTY_VALUE, onSome: volumeLabel },
				),
			)
}

const MemberRow = (h: H, ctx: BillingCtx, member: BillingAccountOrg) => {
	const name = nameOf(member)
	const timeZone = ctx.props.timeZone
	return HStack(h, {
		align: "center",
		justify: "between",
		wrap: true,
		className: "gap-x-6 gap-y-2 px-4 py-3",
	})
		.key(member.orgId)
		.children(
			HStack(h, { gap: "3", shrink: true }).children(
				OrgAvatar(h, name, member.imageUrl),
				VStack(h, { gap: "0.5", shrink: true }).children(
					Typography(h, { size: "sm", weight: "medium", truncate: true }).children(name),
					Typography(h, { size: "2xs", tone: "muted" }).children(
						...(member.linkedAt === undefined
							? ["Billed here"]
							: [
									"Billed here since ",
									Timestamp(h, {
										value: member.linkedAt,
										timeZone,
										label: formatDateInTimezone(member.linkedAt, { timeZone }),
									}),
								]),
					),
				),
			),
			HStack(h, { gap: "4" }).children(
				...(canViewAccountUsage(ctx.props) ? [VolumeCell(h, ctx, member)] : []),
				GatedControl(h, ctx.props, "billing:manage", (isDisabled) => {
					const button = Button(h, { variant: "ghost", size: "sm", isDisabled }, ["Remove"]).attr(
						"aria-label",
						`Remove ${name} from billing`,
					)
					return isDisabled
						? button
						: button.on("click", Msg.ClickedUnlink({ orgId: member.orgId }))
				}),
			),
		)
}

/** The orgs this one pays for, with what each sent this cycle. */
export const BilledOrgsSection = (h: H, ctx: BillingCtx, account: BillingAccount) => {
	const failure = canViewAccountUsage(ctx.props) ? failureOf(ctx.queries.accountUsage) : null
	return SettingsSection(
		h,
		{
			id: "settings-billing-members",
			title: "Billed organizations",
			description: [
				"These organizations keep their own data. Their usage counts toward this plan and appears on this organization's invoice. Volume is for the current cycle.",
			],
			framed: false,
		},
		[
			Panel(h, { divided: true }).children(
				Arr.map(account.members, (member) => MemberRow(h, ctx, member)),
			),
			...(failure === null
				? []
				: [
						ErrorState(h, {
							variant: "row",
							failure,
							title: "Couldn't load each organization's usage",
							onRetry: Msg.ClickedRetryAccountUsage(),
						}),
					]),
		],
	)
}

/** An admin's other orgs to bill this one through; hidden until there is at least one. */
export const LinkSection = (h: H, ctx: BillingCtx): ReadonlyArray<View.Content<Msg>> => {
	const { model } = ctx
	const choices = valueOf(ctx.queries.orgChoices) ?? []
	const target = linkTargetOf(model, ctx.queries)
	if (target === null) return []
	return [
		SettingsSection(
			h,
			{
				id: "settings-billing-link",
				title: "Bill through another organization",
				description: [
					"Move this organization's billing to another organization you administer: one plan, one usage pool and one invoice. Data stays separate.",
				],
			},
			[
				HStack(h, { gap: "3", wrap: true }).children(
					SelectControl(h, {
						id: "settings-billing-link-org",
						className: "w-64 max-w-full text-sm",
						value: target.orgId,
						isDisabled: model.isLinking,
						ariaLabel: "Organization to bill through",
						entries: Arr.map(choices, (choice) => selectOption(choice.orgId, choice.name)),
						onChange: (value) => Msg.ChangedLinkOrg({ value }),
					}),
					Button(h, { variant: "outline", size: "sm", isDisabled: model.isLinking }, [
						`Bill through ${target.name}`,
					]).on("click", Msg.ClickedLink()),
				),
				...(model.linkRejection === null
					? []
					: [
							h.p
								.class("mt-3 font-prose text-sm text-destructive-foreground")
								.attr("role", "alert")
								.children(model.linkRejection),
						]),
			],
		),
	]
}

export const AccountDialogs = (h: H, ctx: BillingCtx, account: BillingAccount | null) => {
	const { model } = ctx
	const target = linkTargetOf(model, ctx.queries)
	const removing =
		account === null || model.unlinkOrgId === null || account.role === "member"
			? null
			: Option.getOrNull(Arr.findFirst(account.members, (member) => member.orgId === model.unlinkOrgId))
	const payer = account === null ? "" : nameOf(account.billingOrg)
	return [
		ConfirmDialog(h, {
			id: "billing-link",
			open: model.isLinkOpen,
			onClose: Msg.ClosedLink(),
			tone: "default",
			hasIcon: false,
			title: `Bill this organization through ${target?.name ?? "another organization"}?`,
			description: [
				`From now on, this organization's usage counts toward ${target?.name ?? "that organization"}'s plan and appears on its invoice. If this organization has its own plan, it is cancelled at the end of its current period. Its data stays where it is.`,
			],
			confirmLabel: `Bill through ${target?.name ?? "it"}`,
			isPending: model.isLinking,
			onConfirm: Msg.ClickedConfirmLink(),
		}),
		ConfirmDialog(h, {
			id: "billing-unlink",
			open: model.isUnlinkOpen,
			onClose: Msg.ClosedUnlink(),
			...(removing === null
				? {
						title: `Stop billing through ${payer}?`,
						description: `This organization's usage stops counting toward ${payer}'s plan. It will then need its own plan.`,
						confirmLabel: `Stop billing through ${payer}`,
					}
				: {
						title: `Remove ${nameOf(removing)}?`,
						description: `${nameOf(removing)} stops being billed through this organization. Its usage from now on leaves this invoice, and it will need its own plan.`,
						confirmLabel: "Remove organization",
					}),
			isPending: model.isUnlinking,
			onConfirm: Msg.ClickedConfirmUnlink(),
		}),
	]
}

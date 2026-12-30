import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { MAPLE_REGION_LABELS } from "@maple/domain/organization-regions"
import { initialsFrom } from "@maple/ui/lib/initials"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { AvatarFallback } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Input } from "@maple/views/kit/Input"
import { SettingRow } from "@maple/views/kit/SettingRow"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { warmAvatarTone } from "@maple/views/kit/avatar-tone"
import { Array as Arr, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AccountSectionSkeleton, AdminOnlyNotice, NoOrganization } from "../../../kit/AccountSkeleton"
import { DangerRow, DangerZone } from "../../../kit/DangerZone"
import { GatedControl } from "../../../kit/GatedControl"
import { ImageDropzone, TypeToConfirmField } from "../../../kit/ImageDropzone"
import { SaveBar } from "../../../kit/SaveBar"
import { SettingsSection, SettingsSections } from "../../../kit/SettingsSection"
import type { OrgInfo } from "../../../queries/settings-general"
import { failureOf } from "../../../queries/result"
import {
	canManage,
	type GeneralQueries,
	GeneralTabMessage as Msg,
	type GeneralTabModel,
	type GeneralTabProps,
	isNameDirty,
	LOGO_INPUT_ID,
	leaveEligibilityOf,
	nameDraftOf,
} from "./model"

type H = Html.H<Msg>
type Ctx = Readonly<{ model: GeneralTabModel; props: GeneralTabProps; queries: GeneralQueries }>

const NO_ORG = "Select or create an organization to manage its settings."

/** What deleting an organization does, checked against `OrganizationDeletionService.delete` and `queueOrgErasures`. */
const DELETION_FACTS = [
	{
		key: "Deleted",
		value: "Telemetry, session replays and source maps stored by Maple, dashboards and share links, alert rules and destinations, API and ingest keys, MCP connections, integrations, error issues, investigations, scrape targets, code reviews and the data platform connection. Stored telemetry goes in the background after you delete.",
		isDestructive: true,
	},
	{
		key: "Vendors",
		value: "Maple revokes its access where the vendor allows it (chat apps, OAuth connections, log drains and webhooks); the GitHub App stays installed until you remove it in GitHub.",
		isDestructive: false,
	},
	{
		key: "Plan",
		value: "The organization's own plan is cancelled: it runs to the end of the period already paid for and does not renew. A plan another organization pays for is not changed.",
		isDestructive: false,
	},
	{
		key: "Kept",
		value: "The audit log, billing records, and some history and settings: anomaly history, AI triage and escalation settings, attribute mappings and sampling.",
		isDestructive: false,
	},
] as const

const DeletionFacts = (h: H) =>
	h.dl.class("flex flex-col gap-1 text-xs").children(
		Arr.map(DELETION_FACTS, (fact) =>
			HStack(h, { gap: "2", align: "stretch" })
				.key(fact.key)
				.children(
					h.dt
						.class(
							fact.isDestructive
								? "w-16 shrink-0 text-destructive"
								: "w-16 shrink-0 text-muted-foreground",
						)
						.children(fact.key),
					h.dd.class("font-prose text-foreground").children(fact.value),
				),
		),
	)

/** The logo preview, else the initials. */
const OrgAvatar = (h: H, name: string, imageUrl: string) =>
	AvatarFallback(
		h,
		{
			corners: "square",
			fill: "none",
			imageUrl,
			className: "size-full",
			fallbackClassName: `font-semibold ${warmAvatarTone(name)}`,
		},
		initialsFrom(name),
	)

/** Every General row: label and hint on the left, the value or control on the right. */
const Row = (h: H, id: string, label: string, hint: string, control: ReadonlyArray<View.Content<Msg>>) =>
	SettingRow(h, {
		ids: { control: id, label: `${id}-label`, description: `${id}-hint` },
		label,
		description: hint,
		control,
		className: "p-4",
	})

const OrganizationSection = (h: H, { model, props, queries }: Ctx, org: OrgInfo) =>
	SettingsSection(
		h,
		{
			id: "settings-general-organization",
			title: "Organization",
			description: ["Logo and name are visible to every member."],
			padded: false,
		},
		[
			h.div.class("divide-y").children(
				Row(
					h,
					LOGO_INPUT_ID,
					"Logo",
					canManage(props)
						? "Saved as soon as you upload. PNG, JPG, WEBP or GIF, up to 10 MB."
						: "Shown beside the name in the organization switcher.",
					[
						ImageDropzone(h, {
							inputId: LOGO_INPUT_ID,
							hint: null,
							preview: OrgAvatar(h, org.name, org.imageUrl),
							isUploading: model.isSavingLogo,
							isDragging: model.isDragging,
							isReadOnly: !canManage(props),
							targetLabel: "Change organization logo",
							changeLabel: "Change logo",
							onPick: Msg.ClickedPickLogo(),
							onFiles: (files) => Msg.PickedLogo({ files }),
							onDragOver: Msg.DraggedOverLogo(),
							onDragLeave: Msg.LeftLogo(),
							onRemove: org.hasImage ? Msg.ClickedRemoveLogo() : undefined,
						}),
					],
				),
				Row(h, "org-name", "Name", "Shown in the organization switcher.", [
					canManage(props)
						? Input(h, { id: "org-name", className: "w-72", isDisabled: model.isSavingName })
								.attrs({ maxlength: "100", placeholder: "Organization name" })
								.value(nameDraftOf(model, queries))
								.on("input", ({ value }) => Msg.ChangedName({ value }))
						: Typography(h, { size: "sm", tone: "foreground", as: "p" })
								.attr("id", "org-name")
								.children(org.name),
				]),
			),
		],
	)

const DataRegionSection = (h: H, org: OrgInfo) => {
	const region = MAPLE_REGION_LABELS[org.region]
	return SettingsSection(
		h,
		{
			id: "settings-general-region",
			title: "Data region",
			description: ["Where this organization's telemetry is stored and processed."],
			padded: false,
		},
		[
			Row(h, "org-region", "Region", "Set when the organization was created. It cannot be changed.", [
				Typography(h, { size: "sm" })
					.attrs({ id: "org-region", title: `Data region: ${region.name}` })
					.children(region.name),
			]),
		],
	)
}

const DangerZoneSection = (h: H, { props, queries }: Ctx, org: OrgInfo) => {
	const leave = leaveEligibilityOf(props, queries)
	return DangerZone(h, { id: "settings-general-danger" }, [
		DangerRow(h, {
			title: "Leave organization",
			description: [
				leave === "last-admin"
					? "You are the only admin. Make another member an admin before you leave."
					: leave === "unknown"
						? "Couldn't check whether you are the only admin. Reload the page to try again."
						: "You lose access until someone invites you again.",
			],
			// A disabled button fires no hover, so its wrapper carries the reason as a tooltip.
			action: h.span
				.attr("title", leave === "last-admin" ? "Make another member an admin first" : undefined)
				.children(
					Button(
						h,
						{
							variant: leave === "allowed" ? "destructive-outline" : "outline",
							size: "sm",
							isDisabled: leave !== "allowed",
						},
						["Leave organization"],
					).on("click", Msg.ClickedLeave()),
				),
		}),
		DangerRow(h, {
			title: "Delete organization",
			description: [
				'Permanently deletes "',
				org.name,
				`" and removes every member's access. This cannot be undone.`,
			],
			details: DeletionFacts(h),
			action: GatedControl(h, props, "organization:manage", (isDisabled) =>
				isDisabled
					? Button(h, { variant: "outline", size: "sm", isDisabled }, ["Delete organization"])
					: Button(h, { variant: "destructive", size: "sm" }, ["Delete organization"]).on(
							"click",
							Msg.ClickedDelete(),
						),
			),
		}),
	])
}

const Dialogs = (h: H, { model }: Ctx, org: OrgInfo) => [
	ConfirmDialog(h, {
		id: "org-leave",
		open: model.isLeaveOpen,
		onClose: Msg.ClosedLeave(),
		title: `Leave ${org.name}?`,
		description:
			"You lose access to its dashboards, alerts and settings until someone invites you again.",
		confirmLabel: "Leave organization",
		isPending: model.isLeaving,
		onConfirm: Msg.ClickedConfirmLeave(),
	}),
	ConfirmDialog(h, {
		id: "org-delete",
		open: model.isDeleteOpen,
		onClose: Msg.ClosedDelete(),
		title: "Delete organization?",
		description: `Permanently deletes "${org.name}" and removes every member's access. This cannot be undone.`,
		confirmLabel: "Delete organization",
		isPending: model.isDeleting,
		isConfirmDisabled: Str.trim(model.confirmText) !== org.name,
		onConfirm: Msg.ClickedConfirmDelete(),
		children: [
			h.div.class("space-y-4").children(
				DeletionFacts(h),
				TypeToConfirmField(h, {
					id: "org-delete-confirm",
					expected: org.name,
					value: model.confirmText,
					onInput: (value) => Msg.ChangedConfirmText({ value }),
				}),
			),
		],
	}),
]

const Loaded = (h: H, ctx: Ctx, org: OrgInfo) =>
	SettingsSections(h, [
		...AdminOnlyNotice(h, {
			isKnownMember: ctx.props.isKnownMember && !canManage(ctx.props),
			permission: "organization:manage",
			adminName: AsyncResult.isSuccess(ctx.queries.admins)
				? ctx.queries.admins.value.firstAdminName
				: null,
		}),
		OrganizationSection(h, ctx, org),
		DataRegionSection(h, org),
		DangerZoneSection(h, ctx, org),
		...SaveBar(h, {
			isDirty: isNameDirty(ctx.model, ctx.queries),
			isPending: ctx.model.isSavingName,
			isSaveDisabled: Str.trim(nameDraftOf(ctx.model, ctx.queries)).length === 0,
			onDiscard: Msg.ClickedDiscardName(),
			onSave: Msg.ClickedSaveName(),
		}),
		...Dialogs(h, ctx, org),
	])

export const generalTabView = (
	h: H,
	model: GeneralTabModel,
	props: GeneralTabProps,
	queries: GeneralQueries,
) => {
	const orgFailure = failureOf(queries.org)
	return AsyncResult.isSuccess(queries.org)
		? queries.org.value === null
			? NoOrganization(h, NO_ORG)
			: Loaded(h, { model, props, queries }, queries.org.value)
		: orgFailure !== null
			? ErrorState(h, {
					failure: orgFailure,
					title: "Couldn't load organization",
					onRetry: Msg.ClickedRetryOrg(),
				})
			: AccountSectionSkeleton(h)
}

import * as Policy from "@maple/domain/policy"
import type { V2ApiKey } from "@maple/domain/http/v2"
import { EMPTY_VALUE } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { apiKeyRowPermissions } from "../../../native/pages/settings/keys/api-key-permissions"
import {
	KEY_TYPE_LABELS,
	keyAccessSummary,
	type KeyRow,
	type KeyType,
} from "../../../native/pages/settings/keys/keys-table"
import { formatDateInTimezone } from "@maple/ui/lib/timezone-format"
import { DateTime, Option, Array as Arr, String as Str } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { badge } from "@maple/views/ui/display"
import { empty, emptyDescription, emptyHeader, emptyMedia, emptyTitle } from "@maple/views/ui/empty"
import { icon } from "@maple/views/ui/icon"
import * as Menu from "@maple/views/ui/menu"
import type * as MenuView from "@maple/views/ui/menu-view"
import { rowActionsMenu } from "@maple/views/ui/row-actions-menu"
import { truncatedText } from "@maple/views/ui/truncated-text"
import { columnHead, dataTable } from "../../kit/data-table"
import { relativeTime } from "../../kit/relative-time"
import { filteredEmpty } from "@maple/views/ui/signal-empty-state"
import { Message } from "./message"
import { canManage, type Model } from "./model"
import { denialReason } from "../../kit/session-grants"
import { typography, typographyClass } from "@maple/views/ui/typography"
import { hstack, hstackClass, vstack, vstackClass } from "@maple/views/ui/stack"
import { timestamp } from "@maple/views/ui/timestamp"
import { statusBadge } from "../../kit/status-badge"

type H = HtmlBuilder<Message>
type Inputs = Readonly<{ nowMs: number; timeZone: string }>

const STATUS_LABELS = { active: "Active", expired: "Expired", revoked: "Revoked" } as const

const TYPE_BADGE = {
	api: "muted",
	mcp: "ok",
} as const satisfies { readonly [Type in KeyType]: "muted" | "ok" }

const COL = {
	name: "w-0 min-w-44 flex-1",
	access: "hidden w-36 shrink-0 @xl:block",
	createdBy: "hidden w-36 shrink-0 @min-[820px]:block",
	lastUsed: "hidden w-20 shrink-0 @2xl:block",
	expires: "w-24 shrink-0",
	menu: "w-7 shrink-0",
}

const ROW_CLASS = "flex items-center gap-4 border-b border-border-subtle px-4 py-3 last:border-0"

const typeBadge = (h: H, type: KeyType): Html =>
	badge(h, { variant: TYPE_BADGE[type], size: "sm", mono: true }, [KEY_TYPE_LABELS[type]])

const rowMenu = (
	h: H,
	model: Model,
	menuId: string,
	label: string,
	entries: ReadonlyArray<MenuView.MenuEntry>,
) =>
	rowActionsMenu(h, {
		slotId: menuId,
		model: model.rowMenus[menuId] ?? Menu.init(menuId),
		entries,
		label,
		toParentMessage: (message) => Message.GotRowMenuMessage({ menuId, message }),
	})

/** "In 3 days" / "Today": the urgency; the date sits under it. */
const expiresInLabel = (expiresAt: number, now: number): string => {
	const days = Math.floor((expiresAt - now) / 86_400_000)
	if (days < 1) return "Today"
	return days === 1 ? "In 1 day" : `In ${days} days`
}

const epochOf = (iso: string | null): number | null =>
	iso === null ? null : Option.getOrNull(Option.map(DateTime.make(iso), DateTime.toEpochMillis))

const keyStatus = (h: H, row: KeyRow, now: number): ReadonlyArray<Html> => {
	const expiresAt = epochOf(row.key.expires_at)
	if (row.status === "revoked") return [statusBadge(h, "revoked", { size: "sm" })]
	if (row.status === "expired") return [statusBadge(h, "expired", { size: "sm" })]
	if (row.status === "expiring" && expiresAt !== null)
		return [statusBadge(h, "expiring", { size: "sm", label: expiresInLabel(expiresAt, now) })]
	return []
}

/** A menu item's lock: disabled with the `api_keys:manage` denial when the viewer may not use it. */
const lockedUnless = (isAllowed: boolean): Pick<MenuView.MenuItemEntry, "isDisabled" | "tooltip"> =>
	isAllowed ? {} : { isDisabled: true, tooltip: { content: [denialReason("api_keys:manage")] } }

const apiRow = (h: H, model: Model, row: KeyRow, inputs: Inputs, formatDate: (iso: string) => Html): Html => {
	const key: V2ApiKey = row.key
	const isDead = row.status === "revoked" || row.status === "expired"
	const can = apiKeyRowPermissions(key, {
		canManageKeys: canManage(model),
		canCreateRestricted: Policy.can(model.grants, "api_keys:create_restricted"),
		userId: model.userId,
	})
	// A live key always lists Roll and Revoke; the ones the viewer may not use are locked with the reason.
	const entries: ReadonlyArray<MenuView.MenuEntry> = key.revoked
		? []
		: [
				...(key.kind === "device"
					? []
					: [
							{
								_tag: "Item" as const,
								value: "roll",
								label: "Roll key",
								icon: "ArrowPathIcon" as const,
								...lockedUnless(can.canRoll),
							},
						]),
				{
					_tag: "Item" as const,
					value: "revoke",
					label: "Revoke key",
					icon: "TrashIcon" as const,
					variant: "destructive" as const,
					...lockedUnless(can.canRevoke),
				},
			]
	return h.div(
		[
			h.Key(row.id),
			h.Class(
				cn(ROW_CLASS, isDead ? "opacity-60" : "hover:bg-surface-sunken active:bg-surface-sunken"),
			),
		],
		[
			h.div(
				[h.Class(cn(COL.name, vstackClass({ gap: "1" })))],
				[
					hstack(h, { gap: "2", shrink: true }, [
						truncatedText(h, {
							text: key.name,
							className: typographyClass({ size: "sm", tone: "foreground", weight: "medium" }),
						}),
						typography(h, { size: "2xs", tone: "muted", mono: true, className: "shrink-0" }, [
							key.key_prefix,
						]),
						typeBadge(h, row.type),
					]),
					...(key.description
						? [
								truncatedText(h, {
									text: key.description,
									className: typographyClass({ size: "2xs", tone: "muted" }),
								}),
							]
						: []),
				],
			),
			truncatedText(h, {
				text: keyAccessSummary(row),
				className: cn(COL.access, "text-foreground-soft text-2xs"),
			}),
			h.div(
				[h.Class(COL.createdBy)],
				[
					vstack(h, { gap: "0.5", shrink: true, className: "text-2xs" }, [
						truncatedText(h, {
							text: key.created_by_email ?? EMPTY_VALUE,
							className: "text-foreground-soft",
						}),
						typography(h, { tone: "muted", truncate: true }, [formatDate(key.created_at)]),
					]),
				],
			),
			h.span(
				[h.Class(cn(COL.lastUsed, typographyClass({ size: "2xs", tone: "muted", truncate: true })))],
				[
					key.last_used_at
						? relativeTime(h, {
								value: key.last_used_at,
								nowMs: inputs.nowMs,
								timeZone: inputs.timeZone,
							})
						: EMPTY_VALUE,
				],
			),
			h.div(
				[h.Class(cn(COL.expires, "flex flex-col items-start gap-0.5 text-2xs"))],
				[
					...keyStatus(h, row, inputs.nowMs),
					h.span(
						[h.Class(row.status === "expiring" ? "text-severity-warn" : "text-muted-foreground")],
						[key.expires_at ? formatDate(key.expires_at) : "Never"],
					),
				],
			),
			h.div(
				[h.Class(cn(COL.menu, "flex items-center justify-end"))],
				entries.length === 0
					? []
					: [rowMenu(h, model, `keys-row-${key.id}`, `Actions for ${key.name}`, entries)],
			),
		],
	)
}

/** A key's date, with the timezone card on hover. */
const dateStamp =
	(h: H, inputs: Inputs) =>
	(iso: string): Html =>
		timestamp(h, {
			value: iso,
			timeZone: inputs.timeZone,
			nowMs: inputs.nowMs,
			label: formatDateInTimezone(iso, { timeZone: inputs.timeZone }),
		})

export const keysTable = (h: H, model: Model, rows: ReadonlyArray<KeyRow>, inputs: Inputs): Html => {
	const formatDate = dateStamp(h, inputs)
	return dataTable(
		h,
		{ ariaLabel: "Keys", stickySurfaceClass: "bg-card", className: "@container border-y-0" },
		[
			columnHead(h, { label: "Name", width: COL.name }),
			columnHead(h, { label: "Access", width: COL.access }),
			columnHead(h, { label: "Created by", width: COL.createdBy }),
			columnHead(h, { label: "Last used", width: COL.lastUsed }),
			columnHead(h, { label: "Expires", width: COL.expires }),
			h.span([h.Class(COL.menu)], []),
		],
		Arr.map(rows, (row) => apiRow(h, model, row, inputs, formatDate)),
	)
}

const DEVICE_COL = {
	name: "w-0 min-w-44 flex-1",
	owner: "hidden w-44 shrink-0 @xl:block",
	created: "hidden w-28 shrink-0 @2xl:block",
	lastUsed: "hidden w-20 shrink-0 @lg:block",
	expires: "w-24 shrink-0",
	menu: "w-7 shrink-0",
}

const deviceRow = (
	h: H,
	model: Model,
	row: KeyRow,
	inputs: Inputs,
	formatDate: (iso: string) => Html,
): Html => {
	const key: V2ApiKey = row.key
	const can = apiKeyRowPermissions(key, {
		canManageKeys: canManage(model),
		canCreateRestricted: Policy.can(model.grants, "api_keys:create_restricted"),
		userId: model.userId,
	})
	const entries: ReadonlyArray<MenuView.MenuEntry> = key.revoked
		? []
		: [
				{
					_tag: "Item",
					value: "revoke",
					label: "Revoke device key",
					icon: "TrashIcon",
					variant: "destructive",
					...lockedUnless(can.canRevoke),
				},
			]
	return h.div(
		[h.Key(row.id), h.Class(cn(ROW_CLASS, "hover:bg-surface-sunken active:bg-surface-sunken"))],
		[
			h.div(
				[h.Class(cn(DEVICE_COL.name, hstackClass({ gap: "2", shrink: true })))],
				[
					truncatedText(h, {
						text: key.name,
						className: typographyClass({ size: "sm", tone: "foreground", weight: "medium" }),
					}),
					typography(h, { size: "2xs", tone: "muted", mono: true, className: "shrink-0" }, [
						key.key_prefix,
					]),
				],
			),
			truncatedText(h, {
				text: key.created_by_email ?? EMPTY_VALUE,
				className: cn(DEVICE_COL.owner, "text-foreground-soft text-2xs"),
			}),
			h.span(
				[
					h.Class(
						cn(
							DEVICE_COL.created,
							typographyClass({ size: "2xs", tone: "muted", truncate: true }),
						),
					),
				],
				[formatDate(key.created_at)],
			),
			h.span(
				[
					h.Class(
						cn(
							DEVICE_COL.lastUsed,
							typographyClass({ size: "2xs", tone: "muted", truncate: true }),
						),
					),
				],
				[
					key.last_used_at
						? relativeTime(h, {
								value: key.last_used_at,
								nowMs: inputs.nowMs,
								timeZone: inputs.timeZone,
							})
						: EMPTY_VALUE,
				],
			),
			h.span(
				[
					h.Class(
						cn(
							DEVICE_COL.expires,
							typographyClass({ size: "2xs", tone: "muted", truncate: true }),
						),
					),
				],
				[key.expires_at ? formatDate(key.expires_at) : "Never"],
			),
			h.div(
				[h.Class(cn(DEVICE_COL.menu, "flex items-center justify-end"))],
				entries.length === 0
					? []
					: [rowMenu(h, model, `keys-row-${key.id}`, `Actions for ${key.name}`, entries)],
			),
		],
	)
}

/** One row per phone with Home Screen widgets: the key its app minted for them. */
export const devicesTable = (h: H, model: Model, rows: ReadonlyArray<KeyRow>, inputs: Inputs): Html => {
	const formatDate = dateStamp(h, inputs)
	return dataTable(
		h,
		{ ariaLabel: "Mobile devices", stickySurfaceClass: "bg-card", className: "@container border-y-0" },
		[
			columnHead(h, { label: "Device key", width: DEVICE_COL.name }),
			columnHead(h, { label: "Owner", width: DEVICE_COL.owner }),
			columnHead(h, { label: "Created", width: DEVICE_COL.created }),
			columnHead(h, { label: "Last used", width: DEVICE_COL.lastUsed }),
			columnHead(h, { label: "Expires", width: DEVICE_COL.expires }),
			h.span([h.Class(DEVICE_COL.menu)], []),
		],
		Arr.map(rows, (row) => deviceRow(h, model, row, inputs, formatDate)),
	)
}

export const keysEmpty = (h: H, model: Model): Html => {
	const needle = Str.trim(model.search)
	if (needle.length > 0)
		return filteredEmpty(h, {
			noun: "keys",
			description: `Nothing matches "${needle}".`,
			className: "py-8",
		})
	return empty(
		h,
		[
			emptyHeader(h, [
				emptyMedia(h, { variant: "icon" }, [icon(h, "KeyIcon")]),
				emptyTitle(h, ["No keys here"]),
				emptyDescription(h, [
					`There are no ${Str.toLowerCase(STATUS_LABELS[model.statusFilter])} keys of this type.`,
				]),
			]),
		],
		"py-8",
	)
}

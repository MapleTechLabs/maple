// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Keys tab's tables: API and MCP keys, and the keys phones minted for their widgets. */
import { floor } from "@maple/math"
import type { V2ApiKey } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import type { Html } from "effect/ui/html"
import { EMPTY_VALUE } from "@maple/ui/lib/format"
import { formatDateInTimezone } from "@maple/ui/lib/timezone-format"
import { cn } from "@maple/ui/lib/utils"
import { Badge } from "@maple/views/kit/Display"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import type { MenuEntry, MenuItemEntry } from "@maple/views/kit/MenuView"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { hstackClass, vstackClass } from "@maple/views/kit/stack.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, DateTime, Option, Array as Arr, String as Str } from "effect"
import { denialReason } from "../../../kit/session-grants"
import { apiKeyRowPermissions } from "./api-key-permissions"
import { KEY_TYPE_LABELS, keyAccessSummary, type KeyRow, type KeyType } from "./keys-table"
import { ColumnHead, DataTable } from "../../../kit/DataTable"
import { RelativeTime } from "../../../kit/RelativeTime"
import { StatusBadge } from "../../../kit/StatusBadge"
import { canManage, type KeysTabModel, KeysTabMessage as Msg, type KeysTabProps } from "./model"

type H = Html.H<Msg>

const STATUS_LABELS = { active: "Active", expired: "Expired", revoked: "Revoked" } as const
const TYPE_BADGE = { api: "muted", mcp: "ok" } as const satisfies {
	readonly [Type in KeyType]: "muted" | "ok"
}

const COL = {
	name: "w-0 min-w-44 flex-1",
	access: "hidden w-36 shrink-0 @xl:block",
	createdBy: "hidden w-36 shrink-0 @min-[820px]:block",
	lastUsed: "hidden w-20 shrink-0 @2xl:block",
	expires: "w-24 shrink-0",
	menu: "w-7 shrink-0",
}

const DEVICE_COL = {
	name: "w-0 min-w-44 flex-1",
	owner: "hidden w-44 shrink-0 @xl:block",
	created: "hidden w-28 shrink-0 @2xl:block",
	lastUsed: "hidden w-20 shrink-0 @lg:block",
	expires: "w-24 shrink-0",
	menu: "w-7 shrink-0",
}

const ROW_CLASS = "flex items-center gap-4 border-b border-border-subtle px-4 py-3 last:border-0"

const TypeBadge = (h: H, type: KeyType) =>
	Badge(h, { variant: TYPE_BADGE[type], size: "sm", mono: true }).children(KEY_TYPE_LABELS[type])

const RowMenu = (h: H, key: V2ApiKey, entries: ReadonlyArray<MenuEntry<Msg>>) =>
	RowActionsMenu(h, {
		key: key.id,
		id: `keys-row-${key.id}`,
		entries,
		label: `Actions for ${key.name}`,
		onEmit: (event) =>
			Msg.PickedRowAction({ keyId: key.id, value: event._tag === "SelectedItem" ? event.value : "" }),
	})

/** "In 3 days" / "Today": the urgency; the date sits under it. */
const expiresInLabel = (expiresAt: number, now: number): string => {
	const days = floor(Num.divideUnsafe(Num.subtract(expiresAt, now), 86_400_000))
	if (days < 1) return "Today"
	return days === 1 ? "In 1 day" : `In ${days} days`
}

const epochOf = (iso: string | null): number | null =>
	iso === null ? null : Option.getOrNull(Option.map(DateTime.make(iso), DateTime.toEpochMillis))

const KeyStatus = (h: H, row: KeyRow, now: number) => {
	const expiresAt = epochOf(row.key.expires_at)
	if (row.status === "revoked") return StatusBadge(h, "revoked", { size: "sm" })
	if (row.status === "expired") return StatusBadge(h, "expired", { size: "sm" })
	if (row.status === "expiring" && expiresAt !== null)
		return StatusBadge(h, "expiring", { size: "sm", label: expiresInLabel(expiresAt, now) })
	return null
}

/** A menu item's lock: disabled with the `api_keys:manage` denial when the viewer may not use it. */
const lockedUnless = (isAllowed: boolean): Pick<MenuItemEntry<Msg>, "isDisabled" | "tooltip"> =>
	isAllowed ? {} : { isDisabled: true, tooltip: { content: [denialReason("api_keys:manage")] } }

const permissionsOf = (key: V2ApiKey, props: KeysTabProps) =>
	apiKeyRowPermissions(key, {
		canManageKeys: canManage(props),
		canCreateRestricted: Policy.can(props.grants, "api_keys:create_restricted"),
		userId: props.userId,
	})

/** A key's date, with the timezone card on hover. */
const DateStamp = (h: H, props: KeysTabProps, iso: string) =>
	Timestamp(h, {
		value: iso,
		timeZone: props.timeZone,
		nowMs: props.nowMs,
		label: formatDateInTimezone(iso, { timeZone: props.timeZone }),
	})

const LastUsed = (h: H, props: KeysTabProps, key: V2ApiKey) =>
	key.last_used_at
		? RelativeTime(h, { value: key.last_used_at, nowMs: props.nowMs, timeZone: props.timeZone })
		: EMPTY_VALUE

const ApiRow = (h: H, props: KeysTabProps, row: KeyRow) => {
	const key = row.key
	const isDead = row.status === "revoked" || row.status === "expired"
	const can = permissionsOf(key, props)
	// A live key always lists Roll and Revoke; the ones the viewer may not use are locked with the reason.
	const entries: ReadonlyArray<MenuEntry<Msg>> = key.revoked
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
	return h.div
		.key(row.id)
		.class(cn(ROW_CLASS, isDead ? "opacity-60" : "hover:bg-surface-sunken active:bg-surface-sunken"))
		.children(
			h.div.class(cn(COL.name, vstackClass({ gap: "1" }))).children(
				HStack(h, { gap: "2", shrink: true }).children(
					TruncatedText(h, {
						text: key.name,
						className: typographyClass({ size: "sm", tone: "foreground", weight: "medium" }),
					}),
					Typography(h, { size: "2xs", tone: "muted", mono: true, className: "shrink-0" }).children(
						key.key_prefix,
					),
					TypeBadge(h, row.type),
				),
				key.description
					? TruncatedText(h, {
							text: key.description,
							className: typographyClass({ size: "2xs", tone: "muted" }),
						})
					: null,
			),
			TruncatedText(h, {
				text: keyAccessSummary(row),
				className: cn(COL.access, "text-foreground-soft text-2xs"),
			}),
			h.div.class(COL.createdBy).children(
				VStack(h, { gap: "0.5", shrink: true, className: "text-2xs" }).children(
					TruncatedText(h, {
						text: key.created_by_email ?? EMPTY_VALUE,
						className: "text-foreground-soft",
					}),
					Typography(h, { tone: "muted", truncate: true }).children(
						DateStamp(h, props, key.created_at),
					),
				),
			),
			h.span
				.class(cn(COL.lastUsed, typographyClass({ size: "2xs", tone: "muted", truncate: true })))
				.children(LastUsed(h, props, key)),
			h.div
				.class(cn(COL.expires, "flex flex-col items-start gap-0.5 text-2xs"))
				.children(
					KeyStatus(h, row, props.nowMs),
					h.span
						.class(row.status === "expiring" ? "text-severity-warn" : "text-muted-foreground")
						.children(key.expires_at ? DateStamp(h, props, key.expires_at) : "Never"),
				),
			h.div
				.class(cn(COL.menu, "flex items-center justify-end"))
				.children(entries.length === 0 ? null : RowMenu(h, key, entries)),
		)
}

export const KeysTable = (h: H, props: KeysTabProps, rows: ReadonlyArray<KeyRow>) =>
	DataTable(
		h,
		{ ariaLabel: "Keys", stickySurfaceClass: "bg-card", className: "@container border-y-0" },
		[
			ColumnHead(h, { label: "Name", width: COL.name }),
			ColumnHead(h, { label: "Access", width: COL.access }),
			ColumnHead(h, { label: "Created by", width: COL.createdBy }),
			ColumnHead(h, { label: "Last used", width: COL.lastUsed }),
			ColumnHead(h, { label: "Expires", width: COL.expires }),
			h.span.class(COL.menu),
		],
		Arr.map(rows, (row) => ApiRow(h, props, row)),
	)

const DeviceRow = (h: H, props: KeysTabProps, row: KeyRow) => {
	const key = row.key
	const can = permissionsOf(key, props)
	const entries: ReadonlyArray<MenuEntry<Msg>> = key.revoked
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
	const muted = (col: string) => cn(col, typographyClass({ size: "2xs", tone: "muted", truncate: true }))
	return h.div
		.key(row.id)
		.class(cn(ROW_CLASS, "hover:bg-surface-sunken active:bg-surface-sunken"))
		.children(
			h.div.class(cn(DEVICE_COL.name, hstackClass({ gap: "2", shrink: true }))).children(
				TruncatedText(h, {
					text: key.name,
					className: typographyClass({ size: "sm", tone: "foreground", weight: "medium" }),
				}),
				Typography(h, { size: "2xs", tone: "muted", mono: true, className: "shrink-0" }).children(
					key.key_prefix,
				),
			),
			TruncatedText(h, {
				text: key.created_by_email ?? EMPTY_VALUE,
				className: cn(DEVICE_COL.owner, "text-foreground-soft text-2xs"),
			}),
			h.span.class(muted(DEVICE_COL.created)).children(DateStamp(h, props, key.created_at)),
			h.span.class(muted(DEVICE_COL.lastUsed)).children(LastUsed(h, props, key)),
			h.span
				.class(muted(DEVICE_COL.expires))
				.children(key.expires_at ? DateStamp(h, props, key.expires_at) : "Never"),
			h.div
				.class(cn(DEVICE_COL.menu, "flex items-center justify-end"))
				.children(entries.length === 0 ? null : RowMenu(h, key, entries)),
		)
}

/** One row per phone with Home Screen widgets: the key its app minted for them. */
export const DevicesTable = (h: H, props: KeysTabProps, rows: ReadonlyArray<KeyRow>) =>
	DataTable(
		h,
		{ ariaLabel: "Mobile devices", stickySurfaceClass: "bg-card", className: "@container border-y-0" },
		[
			ColumnHead(h, { label: "Device key", width: DEVICE_COL.name }),
			ColumnHead(h, { label: "Owner", width: DEVICE_COL.owner }),
			ColumnHead(h, { label: "Created", width: DEVICE_COL.created }),
			ColumnHead(h, { label: "Last used", width: DEVICE_COL.lastUsed }),
			ColumnHead(h, { label: "Expires", width: DEVICE_COL.expires }),
			h.span.class(DEVICE_COL.menu),
		],
		Arr.map(rows, (row) => DeviceRow(h, props, row)),
	)

export const KeysEmpty = (h: H, model: KeysTabModel) => {
	const needle = Str.trim(model.search)
	if (needle.length > 0)
		return FilteredEmpty(h, {
			noun: "keys",
			description: `Nothing matches "${needle}".`,
			className: "py-8",
		})
	return Empty(h, "py-8").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "KeyIcon")),
			EmptyTitle(h).children("No keys here"),
			EmptyDescription(h).children(
				`There are no ${Str.toLowerCase(STATUS_LABELS[model.statusFilter])} keys of this type.`,
			),
		),
	)
}

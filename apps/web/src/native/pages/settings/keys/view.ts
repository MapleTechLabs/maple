// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Keys tab: the filterable key list, the phones' keys, the API reference and the dialogs. */
import type { Html } from "@effect/ui/html"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Panel } from "@maple/views/kit/Panel"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { Select, SelectView, type SelectEntry } from "@maple/views/kit/Select"
import { SkeletonList, SkeletonSlowNote } from "@maple/views/kit/Skeleton"
import { Typography } from "@maple/views/kit/Typography"
import { makeClientErrorBody } from "@maple/web-data/lib/error-messages"
import { Array as Arr, Record as Rec } from "effect"
import { buildDeviceKeyRows, buildKeyRows, filterKeyRows } from "../../../../page/settings/kit/keys-table"
import { ListToolbar } from "../../../kit/ListToolbar"
import { SectionNote, SettingsSection, SettingsSections } from "../../../kit/SettingsSection"
import { CreateKeyDialog } from "./CreateKeyDialog"
import {
	apiKeysOf,
	isLoadFailed,
	type KeysQueries,
	type KeysTabModel,
	KeysTabMessage as Msg,
	type KeysTabProps,
	STATUS_VALUES,
} from "./model"
import { RollKeyDialog } from "./RollKeyDialog"
import { ApiReference, OauthPointer } from "./view-reference"
import { DevicesTable, KeysEmpty, KeysTable } from "./view-table"

type H = Html.H<Msg>

export const KEYS_DESCRIPTION = "Keys for the Maple API and MCP clients. Ingest keys live in Ingestion."

const TYPE_FILTER_LABELS = { all: "All", api: "API", mcp: "MCP" } as const
const STATUS_LABELS = { active: "Active", expired: "Expired", revoked: "Revoked" } as const
const STATUS_ENTRIES: ReadonlyArray<SelectEntry> = Arr.map(STATUS_VALUES, (status) => ({
	_tag: "Item" as const,
	item: { value: status, label: STATUS_LABELS[status] },
}))

/** The `api_keys` stream stopped before its first answer. */
const SYNC_UNAVAILABLE = makeClientErrorBody({
	_tag: "@maple/web/errors/SyncUnavailable",
	code: "sync_unavailable",
	title: "Couldn't load keys",
	message: "Live sync is unavailable.",
	retryable: false,
	recovery: "retry",
})

type Counts = ReturnType<typeof filterKeyRows>

const Toolbar = (h: H, model: KeysTabModel, counts: Counts, isLoaded: boolean) =>
	ListToolbar(h, {
		className: "pb-0",
		leading: SegmentedSelect(h, {
			size: "sm",
			ariaLabel: "Key type",
			value: model.typeFilter,
			onChange: (type) => Msg.ClickedTypeFilter({ type }),
			options: Arr.map(["all", "api", "mcp"] as const, (type) => ({
				value: type,
				// Counts only once the keys are in: a loading "· 0" reads as an empty org.
				label: isLoaded
					? `${TYPE_FILTER_LABELS[type]} · ${counts.typeCounts[type]}`
					: TYPE_FILTER_LABELS[type],
			})),
		}),
		trailing: [
			Select(h, {
				props: { id: "keys-status", value: model.statusFilter, entries: STATUS_ENTRIES },
				onEmit: { ChangedValue: ({ value }) => Msg.ChangedStatusSelect({ value }) },
				view: (select) =>
					h.div.class("contents").children(
						SelectView(h, select, {
							entries: STATUS_ENTRIES,
							ariaLabel: "Key status",
							size: "sm",
							className: "w-36",
							renderValue: () => [STATUS_LABELS[model.statusFilter]],
							renderItem: (option) =>
								isLoaded
									? [
											option.label,
											" · ",
											String(
												new Map<string, number>(
													Rec.toEntries(counts.statusCounts),
												).get(option.value) ?? 0,
											),
										]
									: [option.label],
						}),
					),
			}),
			SearchInput(h, {
				id: "keys-search",
				value: model.search,
				onInput: (value) => Msg.ChangedSearch({ value }),
				onClear: Msg.ClickedClearSearch(),
				placeholder: "Search keys…",
				className: "w-64",
			}),
		],
	})

const Loading = (h: H, rows: number, rowClassName: string) =>
	h.div.children(
		SkeletonList(h, { rows, rowClassName, gap: "2", className: "p-4" }),
		SkeletonSlowNote(h, "px-4 pb-3"),
	)

/** Revoking a phone's key: what stops, and what can bring it back. */
const RevokeDescription = (h: H, model: KeysTabModel) => {
	if (model.revoking === null)
		return "Any integrations using this key will stop working immediately. This action cannot be undone."
	const subject = [
		Typography(h, { tone: "foreground", weight: "medium" }).children(model.revoking.name),
		" (",
		Typography(h, { size: "xs", mono: true }).children(model.revoking.key_prefix),
		")",
	]
	return model.revoking.kind === "device"
		? [
				...subject,
				" stop refreshing on that phone immediately. The app mints a new key only while it stays signed in there.",
			]
		: [...subject, " will stop working immediately. This action cannot be undone."]
}

/** The widget keys phones minted, revocable here when a phone is lost. */
const MobileDevicesSection = (h: H, props: KeysTabProps, queries: KeysQueries) => {
	const apiKeys = apiKeysOf(queries)
	const rows = buildDeviceKeyRows({ apiKeys: apiKeys ?? [], now: props.nowMs })
	return SettingsSection(
		h,
		{
			id: "keys-devices-heading",
			title: "Mobile devices",
			description: [
				"Each phone with Maple Home Screen widgets holds a read-only key for them. Revoke one when a phone is lost or no longer yours.",
			],
			framed: false,
		},
		[
			// The row error draws its own dashed frame, so it skips the solid panel.
			isLoadFailed(queries)
				? ErrorState(h, {
						variant: "row",
						failure: SYNC_UNAVAILABLE,
						title: "Couldn't load devices",
						onRetry: Msg.ClickedRetryLoad(),
					})
				: Panel(h).children(
						apiKeys === null
							? Loading(h, 1, "h-[44px]")
							: rows.length === 0
								? SectionNote(h, "No phones have Home Screen widgets for this organization")
								: DevicesTable(h, props, rows),
					),
		],
	)
}

export const keysTabView = (h: H, model: KeysTabModel, props: KeysTabProps, queries: KeysQueries) => {
	const apiKeys = apiKeysOf(queries)
	const rows = buildKeyRows({ apiKeys: apiKeys ?? [], now: props.nowMs })
	const counts = filterKeyRows(rows, {
		type: model.typeFilter,
		status: model.statusFilter,
		search: model.search,
	})
	const isFailed = isLoadFailed(queries)
	return SettingsSections(h, [
		SettingsSection(h, { id: "keys-heading", title: "Keys", isLead: true, framed: false }, [
			Toolbar(h, model, counts, apiKeys !== null),
			Panel(h).children(
				isFailed
					? ErrorState(h, {
							failure: SYNC_UNAVAILABLE,
							title: "Couldn't load keys",
							onRetry: Msg.ClickedRetryLoad(),
							className: "py-12",
						})
					: apiKeys === null
						? Loading(h, 3, "h-[52px]")
						: counts.visible.length === 0
							? KeysEmpty(h, model)
							: KeysTable(h, props, counts.visible),
			),
		]),
		MobileDevicesSection(h, props, queries),
		OauthPointer(h),
		ApiReference(h, model.isScopesOpen),
		CreateKeyDialog(h, {
			props: {
				id: "keys-create",
				open: props.createKind !== null,
				kind: props.createKind ?? "standard",
				grants: props.grants,
			},
			onEmit: {
				RequestedClose: () => Msg.ClosedCreate(),
				CreatedKey: () => undefined,
				FailedCreate: ({ title, description }) => Msg.FailedCreate({ title, description }),
			},
		}),
		RollKeyDialog(h, {
			props: { id: "keys-roll", apiKey: model.rolling },
			onEmit: {
				RequestedClose: () => Msg.ClosedRoll(),
				FailedRoll: ({ description }) => Msg.FailedRoll({ description }),
			},
		}),
		ConfirmDialog(h, {
			id: "keys-revoke",
			open: model.isRevokeOpen,
			onClose: Msg.ClosedRevoke(),
			title: model.revoking?.kind === "device" ? "Revoke device key?" : "Revoke key?",
			description: RevokeDescription(h, model),
			confirmLabel: "Revoke key",
			onConfirm: Msg.ClickedConfirmRevoke(),
			isPending: model.isRevoking,
		}),
	])
}

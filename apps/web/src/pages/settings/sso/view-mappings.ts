// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The SSO & SCIM tab's role mapping section: IdP groups to roles, first match wins. */
import type { EnterpriseSsoDocument } from "@maple/domain/http"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { DividedList, Strip } from "@maple/views/kit/Rule"
import type { SelectEntry } from "@maple/views/kit/Select"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option } from "effect"
import { SectionNote, SettingsSection } from "../../../kit/SettingsSection"
import {
	canManageSso,
	hasUnmappedGroup,
	isMappingsValid,
	type MappingDraft,
	mappingRows,
	mappingsProblem,
	SsoTabMessage as Msg,
} from "./model"
import {
	ActionButton,
	type H,
	isBusy,
	ROLE_ENTRIES,
	ROLE_LABELS,
	SelectControl,
	type SsoCtx,
	ssoControl,
} from "./view"

const groupLabel = (document: EnterpriseSsoDocument, groupId: string): string => {
	if (groupId === "") return "Pick a group"
	return Option.getOrElse(
		Option.orElse(
			Option.map(
				Arr.findFirst(document.groups, (group) => group.groupId === groupId),
				(group) => group.displayName,
			),
			() =>
				Option.flatMap(
					Arr.findFirst(document.roleMappings, (mapping) => mapping.groupId === groupId),
					(mapping) => Option.fromNullishOr(mapping.groupName),
				),
		),
		() => groupId,
	)
}

const groupEntries = (document: EnterpriseSsoDocument, row: MappingDraft): ReadonlyArray<SelectEntry> => {
	const known = Arr.map(document.groups, (group): SelectEntry => ({
		_tag: "Item",
		item: { value: group.groupId, label: group.displayName },
	}))
	// A mapped group the IdP no longer pushes still shows, so the row reads what it holds.
	const isKnown = row.groupId === "" || Arr.some(document.groups, (group) => group.groupId === row.groupId)
	return isKnown
		? known
		: [...known, { _tag: "Item", item: { value: row.groupId, label: groupLabel(document, row.groupId) } }]
}

type RowInputs = Readonly<{
	document: EnterpriseSsoDocument
	row: MappingDraft
	index: number
	count: number
	isEditable: boolean
}>

const MappingRow = (ctx: SsoCtx, h: H, { document, row, index, count, isEditable }: RowInputs) => {
	// Names each row's buttons, so a screen reader can tell the rows apart.
	const rowName = row.groupId === "" ? `row ${Num.increment(index)}` : groupLabel(document, row.groupId)
	const isDisabled = !isEditable || isBusy(ctx.model)
	return h.li.key(row.key).children(
		// Wraps on narrow screens: the group picker keeps 12rem, role and buttons drop below it.
		HStack(h, { gap: "2", wrap: true, className: "px-4 py-2.5" }).children(
			Typography(h, { size: "xs", tone: "muted", numeric: true, className: "w-5 shrink-0" }).children(
				String(Num.increment(index)),
			),
			h.div.class("min-w-48 flex-1").children(
				SelectControl(h, {
					key: `group-${row.key}`,
					value: row.groupId,
					label: groupLabel(document, row.groupId),
					entries: groupEntries(document, row),
					ariaLabel: `Group for mapping ${Num.increment(index)}`,
					isDisabled,
					onChange: (value) => Msg.PickedMappingGroup({ key: row.key, value }),
				}),
			),
			h.div.class("w-36 shrink-0").children(
				SelectControl(h, {
					key: `role-${row.key}`,
					value: row.role,
					label: ROLE_LABELS[row.role],
					entries: ROLE_ENTRIES,
					ariaLabel: `Role for mapping ${Num.increment(index)}`,
					isDisabled,
					onChange: (value) => Msg.PickedMappingRole({ key: row.key, value }),
				}),
			),
			document.scimEntitled &&
				Arr.map(
					[
						{
							label: `Move ${rowName} up`,
							isOff: index === 0,
							message: Msg.ClickedMoveMapping({ key: row.key, by: -1 }),
							glyph: "ArrowUpIcon" as const,
						},
						{
							label: `Move ${rowName} down`,
							isOff: index === Num.decrement(count),
							message: Msg.ClickedMoveMapping({ key: row.key, by: 1 }),
							glyph: "ArrowDownIcon" as const,
						},
						{
							label: `Remove mapping for ${rowName}`,
							isOff: false,
							message: Msg.ClickedRemoveMapping({ key: row.key }),
							glyph: "TrashIcon" as const,
						},
					],
					(action) =>
						ssoControl(ctx, h, (isLocked) => {
							const button = IconButton(
								h,
								{
									label: action.label,
									isDisabled: isLocked || action.isOff || isBusy(ctx.model),
									hasTooltip: !isLocked,
								},
								[Icon(h, action.glyph)],
							)
							return isLocked ? button : button.on("click", action.message)
						}),
				),
		),
	)
}

const Footer = (ctx: SsoCtx, h: H, document: EnterpriseSsoDocument, rows: ReadonlyArray<MappingDraft>) => {
	const isDirty = ctx.model.mappings !== null
	const problem = mappingsProblem(rows)
	const busy = isBusy(ctx.model)
	return Strip(h, { kind: "foot" }).children(
		HStack(h, { gap: "2", justify: "between" }).children(
			ssoControl(ctx, h, (isLocked) =>
				ActionButton(
					h,
					{
						variant: "ghost",
						size: "sm",
						isDisabled: isLocked || !hasUnmappedGroup(document, rows) || busy,
					},
					[Icon(h, "PlusIcon").attr("data-icon", "inline-start"), "Add mapping"],
					isLocked,
					Msg.ClickedAddMapping(),
				),
			),
			HStack(h, { gap: "2" }).children(
				// A greyed-out Save says why.
				isDirty && problem !== null && Typography(h, { size: "xs", tone: "muted" }).children(problem),
				isDirty &&
					Button(h, { variant: "ghost", size: "sm", isDisabled: busy }, ["Discard"]).on(
						"click",
						Msg.ClickedDiscardMappings(),
					),
				ssoControl(ctx, h, (isLocked) =>
					ActionButton(
						h,
						{
							size: "sm",
							isLoading: ctx.model.pending === "saveMappings",
							isDisabled: isLocked || !isDirty || !isMappingsValid(rows) || busy,
						},
						["Save"],
						isLocked,
						Msg.ClickedSaveMappings(),
					),
				),
			),
		),
	)
}

export const MappingsSection = (ctx: SsoCtx, h: H, document: EnterpriseSsoDocument) => {
	const isEditable = canManageSso(ctx.props) && document.scimEntitled
	const rows = mappingRows(ctx.model, document)
	const isDirty = ctx.model.mappings !== null
	const hasGroups = document.groups.length > 0
	return SettingsSection(
		h,
		{
			id: "settings-sso-mappings",
			title: "Role mapping",
			description: [
				"Members get the role of the first group that matches, top to bottom. Members in no mapped group join as members. A change applies the next time your identity provider pushes the group (in Okta, Push Groups then Push now).",
			],
			padded: false,
		},
		[
			...(hasGroups
				? []
				: [SectionNote(h, "Groups appear here after your identity provider pushes them over SCIM.")]),
			...(rows.length === 0
				? hasGroups
					? [SectionNote(h, "No mappings yet.")]
					: []
				: [
						DividedList(h, { as: "ol", bordered: false }).children(
							Arr.map(rows, (row, index) =>
								MappingRow(ctx, h, { document, row, index, count: rows.length, isEditable }),
							),
						),
					]),
			...(document.scimEntitled && (hasGroups || isDirty) ? [Footer(ctx, h, document, rows)] : []),
		],
	)
}

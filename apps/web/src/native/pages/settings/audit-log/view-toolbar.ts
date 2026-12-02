// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The audit log's toolbar: kind, date range, person, resource, action and affected user, actor and outcome, lookup. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { auditActionLabel, AuditResourceLabels, AuditResources } from "@maple/domain/audit-actions"
import { encodePublicId, PublicIdPrefixes } from "@maple/domain/http/v2"
import { formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { CompactSearchInput } from "@maple/views/kit/CompactSearchInput"
import { Separator } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { Popover, PopoverEvents, PopoverPortal, PopoverWithTrigger } from "@maple/views/kit/Popover"
import { Pressable } from "@maple/views/kit/Pressable"
import { RemovableChip } from "@maple/views/kit/RemovableChip"
import { Select, type SelectEntry, type SelectOption, SelectView } from "@maple/views/kit/Select"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import type { IconName } from "@maple/views/ui/icon"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr, Option, Order, Record as Rec } from "effect"
import { ACTION_ICON, ACTOR_ICONS, OUTCOME_ICONS } from "../../../../page/settings/audit-log/icons"
import {
	AUDIT_RANGE_PRESETS,
	type AuditDateRange,
	type AuditLogFilters,
} from "../../../../page/settings/kit/audit-log-filters"
import { CustomRange, CustomRangeEvents } from "../../../kit/CustomRange"
import { ANY, ANYONE, type AuditCtx, AuditLogTabMessage as Msg, apiKeysOf, membersOf } from "./model"

type H = Html.H<Msg>
type Content = View.Content<Msg, unknown>

type FilterOption<Value extends string> = Readonly<{ value: Value; label: string; icon?: IconName }>

export const ACTOR_FILTERS = [
	{ value: "all", label: "All" },
	{ value: "user", label: "Users", icon: ACTOR_ICONS.user },
	{ value: "api_key", label: "API keys", icon: ACTOR_ICONS.api_key },
	{ value: "agent", label: "Agents", icon: ACTOR_ICONS.agent },
	{ value: "system", label: "System", icon: ACTOR_ICONS.system },
] as const satisfies ReadonlyArray<FilterOption<string>>
export const KIND_OPTIONS = [
	{ value: "changes", label: "Changes", icon: "PencilIcon" },
	{ value: "access", label: "Data access", icon: "EyeIcon" },
	{ value: "all", label: "All" },
] as const satisfies ReadonlyArray<FilterOption<string>>
export const OUTCOME_FILTERS = [
	{ value: "all", label: "All" },
	{ value: "allowed", label: "Allowed", icon: OUTCOME_ICONS.allowed },
	{ value: "denied", label: "Denied", icon: OUTCOME_ICONS.denied },
] as const satisfies ReadonlyArray<FilterOption<string>>

/** Segmented options with their glyph drawn before the label. */
export const withGlyphs = <Value extends string>(h: H, options: ReadonlyArray<FilterOption<Value>>) =>
	Arr.map(options, (option) =>
		option.icon === undefined
			? { value: option.value, label: option.label }
			: { value: option.value, label: option.label, icon: Icon(h, option.icon) },
	)

/** The glyph a filter's trigger leads with, naming the filter once its value replaces the label. */
const FilterGlyph = (h: H, name: IconName) => [Icon(h, name, { className: "text-muted-foreground shrink-0" })]

const rangeLabel = (range: AuditDateRange, timeZone: string): string => {
	if (range.kind === "all") return "All time"
	if (range.kind === "preset")
		return Option.match(
			Arr.findFirst(AUDIT_RANGE_PRESETS, (preset) => preset.value === range.preset),
			{ onNone: () => "All time", onSome: (preset) => preset.label },
		)
	const format = (value: string) => formatTimestampInTimezone(value, { timeZone })
	if (range.since !== undefined && range.until !== undefined)
		return `${format(range.since)} to ${format(range.until)}`
	if (range.since !== undefined) return `Since ${format(range.since)}`
	if (range.until !== undefined) return `Until ${format(range.until)}`
	return "All time"
}

// On a phone the four filters share each row evenly instead of ending wherever their label does.
const FILTER_GROW = "grow basis-36 @md:grow-0 @md:basis-auto"
const SELECT_FIT = cn("w-auto max-w-none @md:max-w-64", FILTER_GROW)

const RANGE_OPTION_CLASS =
	"flex h-7 items-center px-3 text-left text-xs hover:bg-surface-sunken active:bg-surface-sunken"

const DATE_RANGE_ID = "audit-date-range"

export const DateRange = (h: H, ctx: AuditCtx, range: AuditDateRange) => {
	const { model } = ctx
	const timeZone = ctx.props.timeZone
	const label = rangeLabel(range, timeZone)
	const activeKey = range.kind === "all" ? "all" : range.kind === "preset" ? range.preset : null
	const options = [
		{ key: "all", label: "All time" },
		...Arr.map(AUDIT_RANGE_PRESETS, (preset) => ({ key: preset.value, label: preset.label })),
	]
	const optionClass = (isActive: boolean) =>
		cn(
			RANGE_OPTION_CLASS,
			isActive ? typographyClass({ tone: "foreground", weight: "medium" }) : "text-foreground-soft",
		)
	const custom = model.custom
	return Popover(h, {
		key: DATE_RANGE_ID,
		props: { id: DATE_RANGE_ID, open: model.isDateOpen, align: "start" },
		onEmit: (event) =>
			PopoverEvents.match(event, {
				RequestedOpen: () => Msg.ChangedDateOpen({ open: true }),
				RequestedClose: () => Msg.ChangedDateOpen({ open: false }),
			}),
		view: (popover) =>
			h.div.class("contents").children(
				...PopoverWithTrigger(
					h,
					popover,
					popover
						.trigger(
							Button(
								h,
								{
									variant: "outline",
									size: "sm",
									className: cn("justify-start gap-1.5 @md:justify-center", FILTER_GROW),
									slot: "popover-trigger",
								},
								[
									Icon(h, "ClockIcon", { className: "text-muted-foreground" }),
									Typography(h, {
										weight: "normal",
										tone: range.kind === "all" ? "muted" : "foreground",
									}).children(label),
								],
							),
						)
						.attr("aria-label", `Date range: ${label}`),
					PopoverPortal(h, popover, {
						// `w-max`, not `w-auto`: the positioner keeps the presets' width, and auto would stay inside it.
						className: custom === null ? "w-48 p-0" : "w-max max-w-(--available-width) p-0",
					}).children(
						custom !== null
							? CustomRange(h, {
									key: `${custom.startTime ?? ""}|${custom.endTime ?? ""}|${custom.timeZone}`,
									props: { initialSeed: custom },
									onEmit: (event) =>
										CustomRangeEvents.match(event, {
											AppliedRange: (picked) => Msg.AppliedCustomRange(picked),
											CancelledRange: () => Msg.CancelledCustomRange(),
										}),
								})
							: VStack(h, { className: "py-1.5" }).children(
									...Arr.map(options, (option) =>
										Pressable(h, { className: optionClass(option.key === activeKey) })
											.key(option.key)
											.on("click", Msg.ClickedRangePreset({ value: option.key }))
											.children(option.label),
									),
									Separator(
										h,
										"horizontal",
										"mx-3 my-1 data-[orientation=horizontal]:w-auto",
									),
									Pressable(h, { className: optionClass(range.kind === "custom") })
										.on("click", Msg.ClickedCustomRange())
										.children("Custom range…"),
								),
					),
				),
			),
	})
}

/** A filter select with an "any" first item and the picked label shown in the trigger. */
const FilterSelect = (
	h: H,
	options: Readonly<{
		id: string
		value: string | undefined
		anyLabel: string
		ariaLabel: string
		icon: IconName
		items: ReadonlyArray<SelectOption>
		onPick: (value: string) => Msg
	}>,
) => {
	const label =
		options.value === undefined
			? options.anyLabel
			: Option.match(
					Arr.findFirst(options.items, (item) => item.value === options.value),
					{ onNone: () => options.value ?? options.anyLabel, onSome: (item) => item.label },
				)
	const entries: ReadonlyArray<SelectEntry> = [
		{ _tag: "Item", item: { value: ANY, label: options.anyLabel } },
		...Arr.map(options.items, (item): SelectEntry => ({ _tag: "Item", item })),
	]
	return Select(h, {
		key: options.id,
		props: { id: options.id, value: options.value ?? ANY, entries },
		onEmit: { ChangedValue: ({ value }) => options.onPick(value) },
		view: (select) =>
			h.div.class("contents").children(
				...SelectView(h, select, {
					entries,
					ariaLabel: options.ariaLabel,
					size: "sm",
					className: SELECT_FIT,
					leading: FilterGlyph(h, options.icon),
					renderValue: () => [
						Typography(h, {
							truncate: true,
							tone: options.value === undefined ? "muted" : "foreground",
						}).children(label),
					],
				}),
			),
	})
}

const byLabel = Order.mapInput(Order.String, (item: SelectOption) => item.label)

const RESOURCE_TYPE_ITEMS: ReadonlyArray<SelectOption> = Arr.sort(
	Arr.map(Rec.toEntries(AuditResourceLabels), ([value, label]) => ({ value, label })),
	byLabel,
)

const actionItems = (resourceType: string): ReadonlyArray<SelectOption> =>
	Option.match(
		Arr.findFirst(Rec.toEntries(AuditResources), ([key]) => key === resourceType),
		{
			onNone: () => [],
			onSome: ([, resource]) => {
				const verbs: ReadonlyArray<string> = resource.verbs
				return Arr.map(verbs, (verb) => {
					const action = `${resourceType}.${verb}`
					return { value: action, label: auditActionLabel(action) ?? action }
				})
			},
		},
	)

const PersonFilter = (h: H, ctx: AuditCtx, actorId: string | undefined) => {
	const members = membersOf(ctx.queries)
	// Audit rows name a key by its public `key_…` id; the synced rows carry the internal one.
	const keyOptions = Arr.map(apiKeysOf(ctx.queries), (key) => ({
		value: encodePublicId(PublicIdPrefixes.apiKey, key.id),
		label: key.name,
	}))
	const label =
		actorId === undefined
			? "Anyone"
			: Option.match(
					Arr.findFirst([...members, ...keyOptions], (option) => option.value === actorId),
					{ onNone: () => actorId, onSome: (option) => option.label },
				)
	const group = (groupLabel: string, items: ReadonlyArray<SelectOption>): ReadonlyArray<SelectEntry> =>
		items.length > 0 ? [{ _tag: "Group", label: groupLabel, items }] : []
	const entries: ReadonlyArray<SelectEntry> = [
		{ _tag: "Item", item: { value: ANYONE, label: "Anyone" } },
		...group("Members", members),
		...group("API keys", keyOptions),
	]
	return Select(h, {
		key: "audit-person",
		props: { id: "audit-person", value: actorId ?? ANYONE, entries },
		onEmit: { ChangedValue: ({ value }) => Msg.PickedPerson({ value }) },
		view: (select) =>
			h.div.class("contents").children(
				...SelectView(h, select, {
					entries,
					ariaLabel: "Person",
					size: "sm",
					className: SELECT_FIT,
					leading: FilterGlyph(h, ACTOR_ICONS.user),
					renderValue: () => [
						Typography(h, {
							truncate: true,
							tone: actorId === undefined ? "muted" : "foreground",
						}).children(label),
					],
				}),
			),
	})
}

/** The date, person, resource, action and affected-user filters, in one wrapping row. */
export const FilterRow = (h: H, ctx: AuditCtx, filters: AuditLogFilters): ReadonlyArray<Content> => {
	const members = membersOf(ctx.queries)
	return [
		DateRange(h, ctx, filters.range),
		PersonFilter(h, ctx, filters.actorId),
		FilterSelect(h, {
			id: "audit-resource-type",
			value: filters.resourceType,
			anyLabel: "Any resource",
			ariaLabel: "Resource type",
			icon: "CubeIcon",
			items: RESOURCE_TYPE_ITEMS,
			onPick: (value) => Msg.PickedResourceType({ value }),
		}),
		...(filters.resourceType === undefined
			? []
			: [
					FilterSelect(h, {
						id: "audit-action",
						value: filters.action,
						anyLabel: "Any action",
						ariaLabel: "Action",
						icon: ACTION_ICON,
						items: actionItems(filters.resourceType),
						onPick: (value) => Msg.PickedAction({ value }),
					}),
				]),
		...(members.length === 0
			? []
			: [
					FilterSelect(h, {
						id: "audit-affected",
						value: filters.affectedUserId,
						anyLabel: "Any affected user",
						ariaLabel: "Affected user",
						icon: "IdBadgeIcon",
						items: members,
						onPick: (value) => Msg.PickedAffected({ value }),
					}),
				]),
	]
}

/** Filters that have no control of their own, shown as removable chips (a looked-up id, an action). */
export const FilterChips = (h: H, ctx: AuditCtx, filters: AuditLogFilters): ReadonlyArray<Content> => {
	const members = membersOf(ctx.queries)
	const nameOf = (userId: string) =>
		Option.match(
			Arr.findFirst(members, (member) => member.value === userId),
			{ onNone: () => userId, onSome: (member) => member.label },
		)
	const chips: ReadonlyArray<{ key: string; label: string } | null> = [
		filters.resourceId === undefined
			? null
			: { key: "resourceId", label: `Resource ${filters.resourceId}` },
		filters.requestId === undefined ? null : { key: "requestId", label: `Request ${filters.requestId}` },
		// With a resource type picked, the action has its own select.
		filters.action === undefined || filters.resourceType !== undefined
			? null
			: { key: "action", label: auditActionLabel(filters.action) ?? filters.action },
		filters.affectedUserId === undefined || members.length > 0
			? null
			: { key: "affectedUserId", label: `Affected ${nameOf(filters.affectedUserId)}` },
	]
	return Arr.flatMap(chips, (chip) =>
		chip === null
			? []
			: [
					RemovableChip(h, {
						label: chip.label,
						onRemove: Msg.RemovedFilter({ key: chip.key }),
					}).key(chip.key),
				],
	)
}

export const LookupField = (h: H, ctx: AuditCtx): ReadonlyArray<Content> => [
	CompactSearchInput(h, {
		value: ctx.model.lookup,
		placeholder: "Paste an ID or action, then Enter",
		ariaLabel: "Look up an ID or action",
		onInput: (value) => Msg.ChangedLookup({ value }),
		onEnter: Msg.SubmittedLookup(),
		onClear: Msg.ClearedLookup(),
		clearLabel: "Clear lookup",
		className: "h-7 w-full",
	}),
	...(ctx.model.isLookupUnknown
		? [
				HStack(h, { gap: "1.5", align: "start" })
					.attr("role", "status")
					.children(
						Icon(h, "CircleInfoIcon", {
							size: 12,
							className: "text-muted-foreground mt-0.5 shrink-0",
						}),
						Typography(h, { size: "2xs", tone: "muted" }).children(
							"Not something the log filters by. Paste a user, API key, agent, resource or request ID, or an action like dashboard.updated.",
						),
					),
			]
		: []),
]

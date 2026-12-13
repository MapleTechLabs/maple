// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** One layer of the schedule form: its name, people, hand-off, start and weekly windows. */
import { OnCallLocalTime } from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import type { MenuEntry } from "@maple/views/kit/MenuView"
import { SelectControl, selectControlId, selectOption } from "@maple/views/kit/SelectControl"
import { Panel } from "@maple/views/kit/Panel"
import { PersonAvatar } from "@maple/views/kit/PersonAvatar"
import { MultiSegmentedSelect, SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { Number as Num, Array as Arr, Option, Schema } from "effect"
import { memberName, memberOf, type OrgMember } from "../model/shared/org-members"
import {
	type LayerDraft,
	layerErrors,
	MAX_ONCALL_RESTRICTIONS,
	type RestrictionDraft,
	type RotationKind,
	WEEKDAYS,
} from "../model/shared/schedule-draft"
import { PickList } from "../../../kit/PickList"
import { participantMenuId } from "./def"
import { type LayerField, ScheduleFormMessage as Msg } from "./messages"
import { FieldLabel, Shown, TextInput } from "./inputs"

type H = Html.H<Msg>

const isLocalTime = Schema.is(OnCallLocalTime)

/** What a layer reads off the page: the members to pick from and whether errors show. */
export type LayerContext = Readonly<{
	members: ReadonlyArray<OrgMember> | null
	membersError: string | null
	timeZone: string
	isShowingErrors: boolean
	count: number
}>

/** The rotation's people, in order, with an "Add person" menu of the rest. */
const ParticipantsField = (h: H, ctx: LayerContext, layer: LayerDraft, index: number) => {
	const key = layer.key
	const count = layer.participants.length
	const addEntries: ReadonlyArray<MenuEntry<Msg>> = Arr.flatMap(ctx.members ?? [], (member) =>
		Arr.contains(layer.participants, member.userId)
			? []
			: [
					{
						_tag: "Item",
						value: member.userId,
						label: member.name,
						content: [
							HStack(h, { gap: "2", shrink: true, as: "span" }).children(
								PersonAvatar(h, { name: member.name, imageUrl: member.imageUrl, size: "xs" }),
								Typography(h, { truncate: true, className: "min-w-0 flex-1" }).children(
									member.name,
								),
							),
						],
					},
				],
	)
	return VStack(h, { gap: "1.5" }).children(
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children("People, in rotation order"),
		PickList(h, {
			menuId: participantMenuId(key),
			entries: Arr.map(layer.participants, (userId, at) => {
				const name = memberName(ctx.members, userId)
				return {
					key: userId,
					label: name,
					media: PersonAvatar(h, {
						name,
						size: "xs",
						imageUrl: Option.getOrUndefined(
							Option.map(memberOf(ctx.members, userId), (member) => member.imageUrl),
						),
					}),
					removeLabel: `Remove ${name}`,
					onRemove: Msg.ClickedRemoveParticipant({ key, userId }),
					move: {
						context: `layer ${Num.increment(index)}`,
						up: at === 0 ? null : Msg.ClickedMoveParticipant({ key, userId, direction: "up" }),
						down:
							at === Num.decrement(count)
								? null
								: Msg.ClickedMoveParticipant({ key, userId, direction: "down" }),
					},
				}
			}),
			emptyText:
				ctx.membersError === null
					? "Nobody yet. Add who takes turns."
					: `Couldn't load members: ${ctx.membersError}`,
			addEntries,
			addLabel: "Add person",
			onPick: (value) => Msg.PickedParticipant({ key, value }),
			// Names the layer in its buttons: "Remove Ben in layer 2", "Add person to layer 2".
			context: `layer ${Num.increment(index)}`,
		}),
	)
}

const ROTATIONS: ReadonlyArray<Readonly<{ value: RotationKind; label: string }>> = [
	{ value: "daily", label: "Daily" },
	{ value: "weekly", label: "Weekly" },
	{ value: "custom", label: "Custom" },
]

const layerText = (key: string, field: LayerField) => (value: string) =>
	Msg.ChangedLayerText({ key, field, value })

/** How the layer hands off: the kind, then its day and time or its shift length. */
const RotationField = (h: H, layer: LayerDraft, index: number) => {
	const key = layer.key
	return VStack(h, { gap: "2" }).children(
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children("Hand off"),
		SegmentedSelect(h, {
			ariaLabel: `Rotation in layer ${Num.increment(index)}`,
			size: "sm",
			className: "w-fit",
			value: layer.rotation,
			onChange: (rotation) => Msg.PickedRotation({ key, rotation }),
			options: ROTATIONS,
		}),
		HStack(h, { gap: "3", wrap: true, align: "end" }).children(
			layer.rotation === "weekly" &&
				VStack(h, { gap: "1.5" }).children(
					FieldLabel(h, selectControlId(`${key}-weekday`), "Day"),
					SelectControl(h, {
						id: `${key}-weekday`,
						value: layer.handoffWeekday,
						className: "w-32 min-w-0",
						entries: Arr.map(WEEKDAYS, (day) => selectOption(day.value, day.label)),
						onChange: (value) =>
							Msg.PickedHandoffWeekday({
								key,
								weekday: Option.getOrElse(
									Option.map(
										Arr.findFirst(WEEKDAYS, (day) => day.value === value),
										(day) => day.value,
									),
									() => layer.handoffWeekday,
								),
							}),
					}),
				),
			layer.rotation === "custom"
				? TextInput(h, {
						id: `${key}-length`,
						label: "Every, in hours",
						type: "number",
						value: layer.lengthHours,
						className: "w-32",
						onInput: layerText(key, "lengthHours"),
					})
				: TextInput(h, {
						id: `${key}-handoff`,
						label: "At",
						type: "time",
						value: layer.handoffTime,
						className: "w-32",
						onInput: layerText(key, "handoffTime"),
					}),
		),
	)
}

/** One weekly window: its days, from and to (an end at or before the start crosses midnight). */
const RestrictionRow = (
	h: H,
	layer: LayerDraft,
	layerIndex: number,
	windowIndex: number,
	restriction: RestrictionDraft,
) => {
	const key = layer.key
	const restrictionKey = restriction.key
	const isComplete = isLocalTime(restriction.startTime) && isLocalTime(restriction.endTime)
	// Equal times are a full day, as the API reads them: to the same time the next day.
	const midnightNote =
		restriction.endTime === restriction.startTime
			? "Runs 24 hours, to the same time the next day"
			: restriction.endTime < restriction.startTime
				? "Ends the next morning"
				: "Same day"
	return VStack(h, { gap: "2", className: stripClass("box") })
		.key(restrictionKey)
		.children(
			HStack(h, { gap: "2", justify: "between", wrap: true }).children(
				MultiSegmentedSelect(h, {
					ariaLabel: `Days of window ${Num.increment(windowIndex)} in layer ${Num.increment(layerIndex)}`,
					size: "sm",
					className: "flex-wrap",
					value: restriction.weekdays,
					onToggle: (weekday) => Msg.ToggledRestrictionDay({ key, restrictionKey, weekday }),
					options: Arr.map(WEEKDAYS, (day) => ({
						value: day.value,
						label: day.label,
						ariaLabel: day.label,
					})),
				}),
				IconButton(
					h,
					{
						variant: "ghost-muted",
						label: `Remove this window from layer ${Num.increment(layerIndex)}`,
					},
					[Icon(h, "TrashIcon")],
				).on("click", Msg.ClickedRemoveRestriction({ key, restrictionKey })),
			),
			HStack(h, { gap: "3", wrap: true, align: "end" }).children(
				TextInput(h, {
					id: `${restrictionKey}-start`,
					label: "From",
					type: "time",
					value: restriction.startTime,
					className: "w-32",
					onInput: (value) =>
						Msg.ChangedRestrictionTime({ key, restrictionKey, edge: "start", value }),
				}),
				TextInput(h, {
					id: `${restrictionKey}-end`,
					label: "To",
					type: "time",
					value: restriction.endTime,
					className: "w-32",
					onInput: (value) =>
						Msg.ChangedRestrictionTime({ key, restrictionKey, edge: "end", value }),
				}),
				// A time still being typed says nothing about midnight yet.
				isComplete &&
					Typography(h, { size: "xs", tone: "muted", className: "pb-2" }).children(midnightNote),
			),
		)
}

const RestrictionsField = (h: H, ctx: LayerContext, layer: LayerDraft, layerIndex: number) => {
	const errors = layerErrors(layer, ctx.timeZone).restrictions
	return VStack(h, { gap: "2" }).children(
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
			layer.restrictions.length === 0
				? "Always active. Limit it to weekly windows, like nights or weekends."
				: "Only active in these windows",
		),
		Arr.flatMap(layer.restrictions, (restriction, index) => [
			RestrictionRow(h, layer, layerIndex, index, restriction),
			Shown(h, ctx.isShowingErrors, errors[index] ?? Option.none()),
		]),
		Button(
			h,
			{
				variant: "outline",
				size: "sm",
				className: "self-start",
				isDisabled: layer.restrictions.length >= MAX_ONCALL_RESTRICTIONS,
			},
			[Icon(h, "PlusIcon"), "Add window"],
		).on("click", Msg.ClickedAddRestriction({ key: layer.key })),
	)
}

/** "Layer 2, on top": layers are numbered bottom first, and drawn top first. */
export const layerLabel = (index: number, count: number): string =>
	count === 1
		? "Layer 1"
		: index === Num.decrement(count)
			? `Layer ${Num.increment(index)}, on top`
			: index === 0
				? "Layer 1, at the bottom"
				: `Layer ${Num.increment(index)}`

export const LayerBlock = (h: H, ctx: LayerContext, layer: LayerDraft, index: number) => {
	const key = layer.key
	const count = ctx.count
	const errors = layerErrors(layer, ctx.timeZone)
	const shown = (error: Option.Option<string>) => Shown(h, ctx.isShowingErrors, error)
	return Panel(h, { padded: "sm", className: "gap-4" })
		.key(key)
		.children(
			HStack(h, { gap: "2", justify: "between", align: "end" }).children(
				TextInput(h, {
					id: `${key}-name`,
					label: layerLabel(index, count),
					value: layer.name,
					className: "min-w-0 max-w-xs flex-1",
					onInput: layerText(key, "name"),
				}),
				HStack(h, { gap: "0.5" }).children(
					IconButton(
						h,
						{
							label: `Move layer ${Num.increment(index)} up`,
							isDisabled: index === Num.decrement(count),
						},
						[Icon(h, "ArrowUpIcon")],
					).on("click", Msg.ClickedMoveLayer({ key, direction: "up" })),
					IconButton(
						h,
						{ label: `Move layer ${Num.increment(index)} down`, isDisabled: index === 0 },
						[Icon(h, "ArrowDownIcon")],
					).on("click", Msg.ClickedMoveLayer({ key, direction: "down" })),
					IconButton(
						h,
						{ label: `Remove layer ${Num.increment(index)}`, isDisabled: count === 1 },
						[Icon(h, "TrashIcon")],
					).on("click", Msg.ClickedRemoveLayer({ key })),
				),
			),
			shown(errors.name),
			ParticipantsField(h, ctx, layer, index),
			shown(errors.participants),
			RotationField(h, layer, index),
			shown(errors.handoff),
			TextInput(h, {
				id: `${key}-starts`,
				label: `Starts, in ${ctx.timeZone}: the first person holds this shift`,
				type: "datetime-local",
				value: layer.startsAt,
				className: "max-w-sm",
				onInput: layerText(key, "startsAt"),
			}),
			shown(errors.startsAt),
			RestrictionsField(h, ctx, layer, index),
		)
}

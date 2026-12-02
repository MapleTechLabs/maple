// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The calendar feed section, and the page's three dialogs: add override, delete it, and the feed's question. */
import { toEpochMs } from "@maple/ui/lib/time-format"
import type { View } from "@effect/ui"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { CopyableField } from "@maple/views/kit/CopyableField"
import { FieldErrorText } from "@maple/views/kit/Field"
import { FormDialog } from "@maple/views/kit/FormDialog"
import { Icon } from "@maple/views/kit/Icon"
import { Input } from "@maple/views/kit/Input"
import { Label } from "@maple/views/kit/Label"
import { NativeSelect, nativeOption } from "@maple/views/kit/NativeSelect"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr, Option } from "effect"
import { formatShiftEdge } from "../../../../page/alerts/shared/oncall-schedules"
import { memberName } from "../../../../page/alerts/shared/org-members"
import { GatedControl } from "../../../kit/GatedControl"
import { SectionHeading } from "../../../kit/SectionHeading"
import { CALENDAR_FEED_DIALOG_ID, DELETE_OVERRIDE_DIALOG_ID, OVERRIDE_DIALOG_ID } from "./def"
import { calendarFeedSince, overrideIssue } from "./derive"
import { ScheduleMessage as Msg } from "./messages"
import { type H, rangeText, type ScheduleView } from "./view-calendar"

/**
 * The calendar feed: off, on (the link is not shown again), or just made, with the link to copy.
 * Replacing and turning off ask first, since both end the link calendar apps already hold.
 */
export const CalendarFeedSection = (h: H, v: ScheduleView) => {
	const { model, schedule } = v
	const since = calendarFeedSince(model.calendarFeed, schedule)
	const link = model.calendarFeed?.url ?? null
	const grants = { grants: v.grants }
	const act = (label: string, message: Msg) =>
		GatedControl(h, grants, "alerts:manage", (isDisabled) =>
			Button(
				h,
				{ size: "sm", variant: "outline", isDisabled: isDisabled || model.isChangingCalendarFeed },
				[label],
			).on("click", message),
		)
	return h.section
		.class("space-y-3")
		.children(
			SectionHeading(h, { title: "Calendar feed" }),
			Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
				since === null
					? "Subscribe a calendar app to this schedule's shifts. The link works without signing in, so anyone who has it can see who is on call."
					: link === null
						? `A calendar link was made on ${formatShiftEdge(toEpochMs(since), schedule.time_zone)}. It is shown only when it is made: replace it to get a new one.`
						: "Add this link to a calendar app as a subscription. It works without signing in and is not shown again.",
			),
			link !== null &&
				CopyableField(h, { id: "schedule-calendar-link", value: link, copyLabel: "calendar link" }),
			HStack(h, { gap: "2", wrap: true }).children(
				since === null
					? GatedControl(h, grants, "alerts:manage", (isDisabled) =>
							Button(
								h,
								{
									size: "sm",
									variant: "outline",
									isDisabled,
									isLoading: model.isChangingCalendarFeed,
								},
								[Icon(h, "CalendarIcon"), "Create calendar link"],
							).on("click", Msg.ClickedCreateCalendarFeed()),
						)
					: [
							act("Replace link", Msg.ClickedReplaceCalendarFeed()),
							act("Turn off", Msg.ClickedTurnOffCalendarFeed()),
						],
			),
		)
}

export const CalendarFeedDialog = (h: H, v: ScheduleView) => {
	const isOff = v.model.calendarFeedAction === "off"
	return ConfirmDialog(h, {
		id: CALENDAR_FEED_DIALOG_ID,
		open: v.model.isCalendarFeedOpen,
		onClose: Msg.RequestedCloseCalendarFeedDialog(),
		title: isOff ? "Turn off the calendar link?" : "Replace the calendar link?",
		description: isOff
			? "Calendar apps subscribed to it stop updating. You can make a new link later."
			: "The current link stops working at once, so calendar apps subscribed to it stop updating. The new link is shown once.",
		confirmLabel: isOff ? "Turn off" : "Replace link",
		isPending: v.model.isChangingCalendarFeed,
		onConfirm: Msg.ClickedConfirmCalendarFeed(),
	})
}

const DialogField = (h: H, id: string, text: string, control: View.Content<Msg>) =>
	VStack(h, { gap: "1.5" }).children(
		Label(h, { className: typographyClass({ size: "xs", tone: "muted" }) })
			.attr("for", id)
			.children(text),
		control,
	)

/** "Add override": who covers, from when to when on the schedule's clock. */
export const OverrideDialog = (h: H, v: ScheduleView) => {
	const { model, schedule } = v
	const issue = overrideIssue(model.overrideDraft, schedule.time_zone, v.nowMs)
	const id = OVERRIDE_DIALOG_ID
	return FormDialog(h, {
		id,
		open: model.isOverrideOpen,
		onClose: Msg.RequestedCloseOverrideDialog(),
		title: "Add override",
		description: `Put one person on call for a time range, over every layer. Times in ${schedule.time_zone}.`,
		panelClassName: "space-y-4",
		fields: [
			DialogField(
				h,
				`${id}-person`,
				"Who covers",
				NativeSelect(
					h,
					{
						defaultValue: model.overrideDraft.userId,
						className: "w-full",
						isDisabled: v.isMembersFailed,
					},
					[
						nativeOption(
							"",
							v.isMembersFailed
								? "Couldn't load members, try reloading the page"
								: "Pick a person",
						),
						...Arr.map(v.members ?? [], (member) => nativeOption(member.userId, member.name)),
					],
				)
					// A new opening, or the members landing, draws the select afresh on its default.
					.key(`${id}-person-${model.overrideOpenCount}-${(v.members ?? []).length}`)
					.attr("id", `${id}-person`)
					.on("change", ({ value }) => Msg.ChangedOverrideUser({ value })),
			),
			HStack(h, { gap: "3", wrap: true }).children(
				DialogField(
					h,
					`${id}-start`,
					"From",
					Input(h, { id: `${id}-start`, type: "datetime-local" })
						.value(model.overrideDraft.startsAt)
						.on("input", ({ value }) => Msg.ChangedOverrideStart({ value })),
				),
				DialogField(
					h,
					`${id}-end`,
					"To",
					Input(h, { id: `${id}-end`, type: "datetime-local" })
						.value(model.overrideDraft.endsAt)
						.on("input", ({ value }) => Msg.ChangedOverrideEnd({ value })),
				),
			),
			model.isShowingOverrideErrors &&
				Option.match(issue, {
					onNone: () => null,
					onSome: (text) => FieldErrorText(h).attr("role", "alert").children(text),
				}),
			model.overrideError !== null &&
				Alert(h, { variant: "crit", size: "sm" }).children(
					Icon(h, "CircleXmarkIcon"),
					AlertTitle(h).children("Couldn't create the override"),
					AlertDescription(h).children(model.overrideError),
				),
		],
		onSubmit: Msg.ClickedCreateOverride(),
		submitLabel: "Add override",
		isPending: model.isCreatingOverride,
	})
}

/** "Delete {person}'s override?": the layers decide that window again. */
export const DeleteOverrideDialog = (h: H, v: ScheduleView) => {
	const overrides = v.overrides._tag === "Loaded" ? v.overrides.value : []
	const target = Arr.findFirst(overrides, (override) => override.id === v.model.confirmDeleteOverrideId)
	const name = Option.getOrElse(
		Option.map(target, (override) => `${memberName(v.members, override.user_id)}'s override`),
		() => "this override",
	)
	return ConfirmDialog(h, {
		id: DELETE_OVERRIDE_DIALOG_ID,
		open: v.model.isDeleteOverrideOpen,
		onClose: Msg.RequestedCloseDeleteOverrideDialog(),
		title: `Delete ${name}?`,
		description: Option.match(target, {
			onNone: () => "The layers decide who is on call again.",
			onSome: (override) =>
				`The layers decide who is on call again from ${rangeText(toEpochMs(override.starts_at), toEpochMs(override.ends_at), v.schedule.time_zone)}.`,
		}),
		confirmLabel: "Delete override",
		isPending: v.model.deletingOverrideId !== null,
		onConfirm: Msg.ClickedConfirmDeleteOverride(),
	})
}

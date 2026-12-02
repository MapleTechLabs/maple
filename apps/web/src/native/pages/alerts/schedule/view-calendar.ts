// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The schedule page's body: who left, the coverage calendar and the upcoming overrides. */
import { uncoveredIntervals } from "@maple/alerting-core/oncall"
import type { V2OnCallOverride, V2OnCallSchedule, V2OnCallShift, V2OnCallShifts } from "@maple/domain/http/v2"
import type * as Policy from "@maple/domain/policy"
import { toEpochMs } from "@maple/ui/lib/time-format"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { BorderedBox } from "@maple/views/kit/BorderedBox"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { PersonLabel } from "@maple/views/kit/PersonAvatar"
import { DividedList } from "@maple/views/kit/Rule"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option } from "effect"
import type { PreviewShift } from "../../../../page/alerts/shared/coverage-preview"
import { editScheduleHref, formatShiftEdge } from "../../../../page/alerts/shared/oncall-schedules"
import { memberImageOf, memberName, type OrgMember } from "../../../../page/alerts/shared/org-members"
import { departedSentence } from "../../../../page/alerts/shared/schedule-health"
import { CoveragePreview } from "../../../kit/CoveragePreview"
import { GatedControl } from "../../../kit/GatedControl"
import { SectionHeading } from "../../../kit/SectionHeading"
import { CALENDAR_SCOPE, type ScheduleModel } from "./def"
import { ScheduleMessage as Msg } from "./messages"

export type H = Html.H<Msg>

/** A read the view draws: still loading, failed, or loaded. */
export type Read<A> =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure }>
	| Readonly<{ _tag: "Loaded"; value: A }>

/** What the body reads: the Model, the schedule and the reads around it. */
export type ScheduleView = Readonly<{
	model: ScheduleModel
	schedule: V2OnCallSchedule
	nowMs: number
	range: Readonly<{ fromMs: number; toMs: number }> | null
	readRange: Readonly<{ fromMs: number; toMs: number }> | null
	shifts: Read<V2OnCallShifts>
	overrides: Read<ReadonlyArray<V2OnCallOverride>>
	/** `null` until the directory answers, and after it fails: names then read neutrally. */
	members: ReadonlyArray<OrgMember> | null
	isMembersFailed: boolean
	grants: ReadonlyArray<Policy.Permission>
	mayManage: boolean
	viewerZone: string
}>

export const rangeText = (startMs: number, endMs: number, timeZone: string) =>
	`${formatShiftEdge(startMs, timeZone)} to ${formatShiftEdge(endMs, timeZone)}`

/** What happens to the shifts of someone who left, including when nobody is left to take them. */
const DEPARTED_SHIFTS =
	"Their shifts pass to the next person in the rotation who is still in the org, and go uncovered when nobody is."

/** Participants who left the org: who, what happens to their shifts, and where to take them out. */
export const DepartedNotice = (h: H, v: ScheduleView) =>
	Option.match(departedSentence(v.members, v.schedule), {
		onNone: () => null,
		onSome: (sentence) =>
			Alert(h, { variant: "warn", role: "status" }).children(
				Icon(h, "CircleWarningIcon"),
				AlertTitle(h).children(sentence),
				AlertDescription(h).children(
					h.p.children(
						v.mayManage
							? [
									`${DEPARTED_SHIFTS} `,
									TextLink(h, { href: editScheduleHref(v.schedule.id) }).children(
										"Edit the schedule",
									),
									" to take them out of it.",
								]
							: [
									`${DEPARTED_SHIFTS} An org admin or engineer can edit the schedule to take them out of it.`,
								],
					),
				),
			),
	})

const previewShiftOf = (shift: V2OnCallShift): PreviewShift => ({
	userId: shift.user_id,
	startMs: toEpochMs(shift.starts_at),
	endMs: toEpochMs(shift.ends_at),
	isOverride: shift.source.kind === "override",
})

/** The calendar: the same coverage timeline the editor previews, from the server's shifts. */
export const CalendarSection = (h: H, v: ScheduleView) => {
	const { schedule, model, nowMs } = v
	// The axis names the schedule's zone; the note only says when the viewer's differs.
	const noteParts = [
		...(v.viewerZone === schedule.time_zone ? [] : [`Your time zone is ${v.viewerZone}.`]),
		...(v.mayManage ? ["Pick a shift in the final row to cover it with an override."] : []),
	]
	const preview = (
		fromMs: number,
		toMs: number,
		shifts: Option.Option<V2OnCallShifts>,
		placeholder?: View.Content<Msg>,
	) => {
		const final = Option.match(shifts, {
			onNone: () => [],
			onSome: (s) => Arr.map(s.final, previewShiftOf),
		})
		return CoveragePreview(h, {
			scope: CALENDAR_SCOPE,
			title: `Shifts for ${schedule.name}`,
			timeZone: schedule.time_zone,
			fromMs,
			toMs,
			nowMs,
			weekOffset: model.weekOffset,
			rangeDays: model.rangeDays,
			lanes: Arr.map(schedule.layers, (layer, index) => ({
				key: `layer-${index}`,
				label: layer.name,
				detail: `Layer ${index + 1}`,
				shifts: Option.map(shifts, (s) => Arr.map(s.layers[index] ?? [], previewShiftOf)),
				emptyText: "Not active in this period",
			})),
			final,
			gaps: uncoveredIntervals(final, Math.max(fromMs, nowMs), toMs),
			nameOf: (userId) => memberName(v.members, userId),
			onPrevious: Msg.ClickedPreviousWeek(),
			onNext: Msg.ClickedNextWeek(),
			onToday: Msg.ClickedThisWeek(),
			onRange: (days) => Msg.PickedRange({ days }),
			onFocusGap: (index) => Msg.ClickedGap({ index }),
			// Only a final shift that has not ended opens an override, and only for someone who may add one.
			onFinalShift: (shift) =>
				v.mayManage && shift.endMs > nowMs
					? Option.some(Msg.ClickedShift({ startMs: shift.startMs, endMs: shift.endMs }))
					: Option.none(),
			note: noteParts.length === 0 ? undefined : Arr.join(noteParts, " "),
			placeholder,
		})
	}
	const loading = (fromMs: number, toMs: number) =>
		preview(fromMs, toMs, Option.none(), Skeleton(h, { className: "h-40 w-full" }))
	// Shifts kept from another range (a read in flight, either end moved) draw as the skeleton: a
	// shorter read on a longer axis would show its missing days as one long gap.
	const loaded = (fromMs: number, toMs: number, shifts: V2OnCallShifts) =>
		v.readRange !== null &&
		toEpochMs(shifts.from) === v.readRange.fromMs &&
		toEpochMs(shifts.to) === v.readRange.toMs
			? preview(fromMs, toMs, Option.some(shifts))
			: loading(fromMs, toMs)
	const body = (() => {
		if (v.range === null) return Skeleton(h, { className: "h-40 w-full" })
		const { fromMs, toMs } = v.range
		switch (v.shifts._tag) {
			case "Loading":
				return loading(fromMs, toMs)
			case "Failed":
				return preview(
					fromMs,
					toMs,
					Option.none(),
					ErrorState(h, {
						failure: v.shifts.failure,
						title: "Couldn't load the shifts",
						onRetry: Msg.ClickedRetryShifts(),
					}),
				)
			case "Loaded":
				return loaded(fromMs, toMs, v.shifts.value)
		}
	})()
	return h.section.class("space-y-3").children(body)
}

const OverrideRow = (h: H, v: ScheduleView, override: V2OnCallOverride) => {
	const name = memberName(v.members, override.user_id)
	const range = rangeText(toEpochMs(override.starts_at), toEpochMs(override.ends_at), v.schedule.time_zone)
	return h.li
		.key(override.id)
		.class("px-4 py-3")
		.children(
			HStack(h, { gap: "3", justify: "between" }).children(
				PersonLabel(h, { name, ...memberImageOf(v.members, override.user_id), detail: range }),
				GatedControl(h, { grants: v.grants }, "oncall:manage", (isLocked) =>
					IconButton(
						h,
						{
							variant: "ghost-muted",
							label: `Delete ${name}'s override, ${range}`,
							isDisabled: isLocked || v.model.deletingOverrideId === override.id,
						},
						[Icon(h, "TrashIcon")],
					).on("click", Msg.ClickedDeleteOverride({ overrideId: override.id })),
				),
			),
		)
}

export const OverridesSection = (h: H, v: ScheduleView) => {
	const overrides = v.overrides._tag === "Loaded" ? v.overrides.value : []
	return h.section.class("space-y-3").children(
		SectionHeading(h, { title: "Upcoming overrides" }),
		v.overrides._tag === "Failed"
			? ErrorState(h, {
					failure: v.overrides.failure,
					title: "Couldn't load the overrides",
					onRetry: Msg.ClickedRetryOverrides(),
				})
			: overrides.length === 0
				? Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
						v.overrides._tag === "Loading"
							? "Loading overrides…"
							: "No overrides. One puts a person on call for a time range, over every layer.",
					)
				: BorderedBox(h, { overflow: "hidden" }).children(
						DividedList(h, { as: "ul", bordered: false }).children(
							Arr.map(overrides, (override) => OverrideRow(h, v, override)),
						),
					),
	)
}

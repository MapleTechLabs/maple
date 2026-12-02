// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/alerts/schedules/$scheduleId`: a schedule's calendar, its overrides and its calendar feed. */
import { Component, Subscription } from "@effect/ui"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { PersonLabel } from "@maple/views/kit/PersonAvatar"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { Clock, Effect, Option, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	editScheduleHref,
	formatShiftEdge,
	oncallTabHref,
} from "../../../../page/alerts/shared/oncall-schedules"
import { memberImageOf, memberName } from "../../../../page/alerts/shared/org-members"
import { appRequestsLayer } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { DashboardPage } from "../../../kit/DashboardPage"
import { DetailTitle, DetailTitleSkeleton } from "../../../kit/DetailHeader"
import { GatedControl } from "../../../kit/GatedControl"
import { ResourceNotFound } from "../../../kit/ResourceNotFound"
import {
	ListOnCallShifts,
	ListOrgMembers,
	ListScheduleOverrides,
	RefreshAfterOverrideWrite,
	RefreshScheduleHeader,
	RefreshScheduleShifts,
	RetrieveOnCallSchedule,
} from "../../../queries/oncall"
import { ReadSessionGrants } from "../../../queries/session-grants"
import {
	canManageOnCall,
	ENTRY_MODEL,
	grantsOf,
	rangeOf,
	readRangeOf,
	SCHEDULE_BREADCRUMBS,
	ScheduleDef,
	scheduleIdOf,
	scheduleValueOf,
	valueOf,
} from "./def"
import {
	CreateCalendarFeed,
	CreateOverride,
	DeleteCalendarFeed,
	DeleteOverride,
	ReadScheduleClock,
	ScheduleMessage as Msg,
} from "./messages"
import { scheduleUpdate } from "./update"
import {
	CalendarSection,
	DepartedNotice,
	type H,
	OverridesSection,
	type Read,
	type ScheduleView,
} from "./view-calendar"
import { CalendarFeedDialog, CalendarFeedSection, DeleteOverrideDialog, OverrideDialog } from "./view-dialogs"

/** The now line and the range follow the clock, on the hub's 30-second cadence. */
const CLOCK_TICK = "30 seconds"

const failureOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): LoadFailure | null =>
	AsyncResult.matchWithError(result, {
		onInitial: () => null,
		onError: (failure): LoadFailure | null => failure,
		onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
		onSuccess: () => null,
	})

/** A read as the view draws it; a failed re-read keeps the last answer on screen. */
const readOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): Read<A> =>
	Option.match(AsyncResult.value(result), {
		onSome: (value) => ({ _tag: "Loaded", value }),
		onNone: () => {
			const failure = failureOf(result)
			return failure === null ? { _tag: "Loading" } : { _tag: "Failed", failure }
		},
	})

const NotFound = (h: H) =>
	DashboardPage(h, {}, [
		ResourceNotFound(h, {
			title: "Schedule not found",
			description: "It may have been deleted, or the link is stale.",
			back: { href: oncallTabHref(), label: "Back to on-call" },
		}),
	])

const HeaderMeta = (h: H, v: ScheduleView) =>
	Option.match(Option.fromNullishOr(v.schedule.on_call_now), {
		onNone: () => Typography(h, { size: "sm", tone: "muted" }).children("Nobody is on call right now"),
		onSome: (now) =>
			PersonLabel(h, {
				name: memberName(v.members, now.user_id),
				...memberImageOf(v.members, now.user_id),
				detail: `On call until ${formatShiftEdge(toEpochMs(now.ends_at), v.schedule.time_zone)}`,
			}),
	})

const HeaderActions = (h: H, v: ScheduleView) => {
	const grants = { grants: v.grants }
	return HStack(h, { gap: "2" }).children(
		GatedControl(h, grants, "oncall:manage", (isDisabled) => {
			const children = [Icon(h, "PencilIcon"), "Edit schedule"] as const
			return isDisabled
				? Button(h, { size: "sm", variant: "outline", isDisabled }, children)
				: LinkButton(
						h,
						{ size: "sm", variant: "outline", href: editScheduleHref(v.schedule.id) },
						children,
					)
		}),
		GatedControl(h, grants, "oncall:manage", (isDisabled) =>
			Button(h, { size: "sm", isDisabled }, [Icon(h, "PlusIcon"), "Add override"]).on(
				"click",
				Msg.ClickedNewOverride(),
			),
		),
	)
}

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const scheduleImpl: Parameters<typeof ScheduleDef.make>[0] = {
	init: ($) => $.set(ENTRY_MODEL).run(ReadScheduleClock.make({})),
	update: scheduleUpdate,
	subscriptions: () => [
		reportBreadcrumbs(SCHEDULE_BREADCRUMBS),
		Subscription.make("schedule-clock", true, () =>
			Stream.tick(CLOCK_TICK).pipe(
				Stream.drop(1),
				Stream.mapEffect(() =>
					Effect.map(Clock.currentTimeMillis, (nowMs) => Msg.ReadClock({ nowMs })),
				),
			),
		),
	],
	view: (h, model) => {
		const props = h.props
		if (scheduleIdOf(props) === null) return NotFound(h)
		const schedule = scheduleValueOf(h.queries.schedule)
		if (schedule === null) {
			const failure = failureOf(h.queries.schedule)
			if (failure !== null)
				return failure.code === "oncall_schedule_not_found"
					? NotFound(h)
					: DashboardPage(h, {}, [
							ErrorState(h, {
								failure,
								title: "Couldn't load the schedule",
								onRetry: Msg.ClickedRetry(),
							}),
						])
			return DashboardPage(h, { titleContent: DetailTitleSkeleton(h) }, [
				Skeleton(h, { className: "h-48 w-full" }),
				Skeleton(h, { className: "h-24 w-full" }),
			])
		}
		const v: ScheduleView = {
			model,
			schedule,
			nowMs: model.nowMs ?? 0,
			range: rangeOf(model, schedule),
			readRange: readRangeOf(model, schedule),
			shifts: readOf(h.queries.shifts),
			overrides: readOf(h.queries.overrides),
			members: valueOf(h.queries.members),
			isMembersFailed: AsyncResult.isFailure(h.queries.members),
			grants: grantsOf(props, h.queries.grants),
			mayManage: canManageOnCall(props, h.queries.grants),
			viewerZone: props.context.timeZone,
		}
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					titleContent: DetailTitle(h, {
						kind: ["On-call schedule", schedule.time_zone],
						title: [schedule.name],
						meta: [HeaderMeta(h, v)],
					}),
					actions: HeaderActions(h, v),
					gap: "lg",
				},
				[
					DepartedNotice(h, v),
					CalendarSection(h, v),
					OverridesSection(h, v),
					CalendarFeedSection(h, v),
				],
			),
			OverrideDialog(h, v),
			DeleteOverrideDialog(h, v),
			CalendarFeedDialog(h, v),
		)
	},
}

export const SchedulePageNoDeps = ScheduleDef.make(scheduleImpl)

export const SchedulePage = SchedulePageNoDeps.pipe(
	Component.provide([
		RetrieveOnCallSchedule.layer,
		ListOnCallShifts.layer,
		ListScheduleOverrides.layer,
		ListOrgMembers.layer,
		ReadSessionGrants.layer,
		RefreshScheduleHeader.layer,
		RefreshScheduleShifts.layer,
		RefreshAfterOverrideWrite.layer,
		CreateOverride.layer,
		DeleteOverride.layer,
		CreateCalendarFeed.layer,
		DeleteCalendarFeed.layer,
		...appRequestsLayer,
	]),
)

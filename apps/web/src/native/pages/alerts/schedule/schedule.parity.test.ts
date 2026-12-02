// Baselines: the Foldkit schedule page's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { foldkitHtml } from "@maple/views/parity/render"
import type * as Dialog from "@maple/views/ui/dialog"
import { Array as Arr, Option, Result, Schema } from "effect"
import { AsyncData } from "foldkit"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import { ORG } from "../../../../page/kit/alert-test-rows"
import {
	checkoutCalendarFeed,
	checkoutShifts,
	memberId,
	ONCALL_NOW,
} from "../../../../page/alerts/shared/oncall-test-fixtures"
import { Message } from "../../../../page/alerts/schedule/message"
import type { Model } from "../../../../page/alerts/schedule/model"
import { init, readRangeOf, update } from "../../../../page/alerts/schedule/update"
import { view } from "../../../../page/alerts/schedule/view"
import { DEFAULT_RAW_ID, failure, type ScheduleAnswers, type ScheduleEdit, SCHEDULE_STATES } from "./states"

const context: PageContext = { orgId: Schema.decodeSync(OrgId)(ORG), pinnedNamespace: null, timeZone: "UTC" }

const result = <A, E>(answer: Readonly<{ ok: A }> | Readonly<{ failed: E }>) =>
	"ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)

type Step = (model: Model) => ReadonlyArray<Message>

const firstOverrideId = (model: Model) =>
	Option.getOrThrow(Arr.head(Option.getOrElse(AsyncData.getData(model.overrides.data), () => []))).id

const editMessage = (model: Model, edit: ScheduleEdit, nowMs: number): Message => {
	switch (edit) {
		case "override":
			return Message.ClickedNewOverride()
		case "pick":
			return Message.ChangedOverrideUser({ value: memberId(7) })
		case "create":
			return Message.ClickedCreateOverride()
		case "create-failed":
			return Message.CompletedCreateOverride({
				openCount: model.overrideOpenCount,
				result: Result.fail({ ...failure, message: "The override overlaps a freeze window." }),
			})
		case "delete":
			return Message.ClickedDeleteOverride({ overrideId: firstOverrideId(model) })
		case "confirm-delete":
			return Message.ClickedConfirmDeleteOverride()
		case "feed-create":
			return Message.ClickedCreateCalendarFeed()
		case "feed-made":
			return Message.CompletedCreateCalendarFeed({
				result: Result.succeed(checkoutCalendarFeed(nowMs)),
			})
		case "feed-replace":
			return Message.ClickedReplaceCalendarFeed()
		case "feed-off":
			return Message.ClickedTurnOffCalendarFeed()
		case "feed-confirm":
			return Message.ClickedConfirmCalendarFeed()
	}
}

const stepsOf = (answers: ScheduleAnswers): ReadonlyArray<Step> => {
	const nowMs = answers.nowMs ?? ONCALL_NOW
	const weekOffset = answers.weekOffset ?? 0
	const { grants, schedule, overrides, shifts, members } = answers
	return [
		() =>
			members === undefined
				? []
				: [
						Message.CompletedFetchMembers({
							result:
								members === "failed" ? Result.fail("Clerk is down") : Result.succeed(members),
						}),
					],
		() => (grants === undefined ? [] : [Message.CompletedFetchSession({ orgId: ORG, grants })]),
		() => [Message.ReadClock({ nowMs })],
		// The range is picked before the schedule lands, so the shifts are read for it once.
		() => (answers.rangeDays === undefined ? [] : [Message.PickedRange({ days: answers.rangeDays })]),
		() =>
			// `makeBy` makes at least one: week 0 moves nowhere.
			weekOffset === 0
				? []
				: Arr.makeBy(Math.abs(weekOffset), () =>
						weekOffset > 0 ? Message.ClickedNextWeek() : Message.ClickedPreviousWeek(),
					),
		(model) =>
			schedule === undefined
				? []
				: [
						Message.CompletedFetchSchedule({
							key: model.schedule.key ?? "",
							readAtMs: nowMs,
							result: result(schedule),
						}),
					],
		(model) =>
			overrides === undefined
				? []
				: [
						Message.CompletedFetchOverrides({
							key: model.overrides.key ?? "",
							result: result(overrides),
						}),
					],
		(model) =>
			shifts === undefined
				? []
				: Option.match(readRangeOf(model), {
						onNone: () => [],
						onSome: ({ fromMs, toMs }) => [
							Message.CompletedFetchShifts({
								key: model.shifts.key ?? "",
								result:
									shifts === "ok"
										? Result.succeed(checkoutShifts(nowMs, fromMs, toMs))
										: Result.fail(shifts.failed),
							}),
						],
					}),
	]
}

const idle = (dialog: Dialog.Model): Dialog.Model => ({
	...dialog,
	animation: { ...dialog.animation, transitionState: "Idle" },
})

/** The dialogs settled, as a native dialog draws them. */
const settled = (model: Model): Model => ({
	...model,
	overrideDialog: idle(model.overrideDialog),
	deleteOverrideDialog: idle(model.deleteOverrideDialog),
	calendarFeedDialog: idle(model.calendarFeedDialog),
})

const apply = (model: Model, messages: ReadonlyArray<Message>) =>
	Arr.reduce(messages, model, (current, message) => update(current, message, context).model)

const modelOf = (answers: ScheduleAnswers): Model => {
	const nowMs = answers.nowMs ?? ONCALL_NOW
	const entered = init(
		{ _tag: "AlertsSchedule", scheduleId: answers.rawScheduleId ?? DEFAULT_RAW_ID, search: {} },
		context,
	).model
	const loaded = Arr.reduce(stepsOf(answers), entered, (model, step) => apply(model, step(model)))
	const edited = Arr.reduce(answers.edits ?? [], loaded, (model, edit) =>
		apply(model, [editMessage(model, edit, nowMs)]),
	)
	return settled(edited)
}

describe("schedule page baselines", () => {
	it.each(SCHEDULE_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(modelOf(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})

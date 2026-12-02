// Baselines: the Foldkit schedule form's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { UserId } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import { ORG } from "../../../../page/kit/alert-test-rows"
import {
	checkoutOverrides,
	checkoutSchedule,
	memberId,
	ONCALL_NOW,
	oncallMembers,
	schedulePublicId,
} from "../../../../page/alerts/shared/oncall-test-fixtures"
import { Message } from "../../../../page/alerts/schedule-form/message"
import type { Model } from "../../../../page/alerts/schedule-form/model"
import { init, update } from "../../../../page/alerts/schedule-form/update"
import { view } from "../../../../page/alerts/schedule-form/view"

const context: PageContext = { orgId: Schema.decodeSync(OrgId)(ORG), pinnedNamespace: null, timeZone: "UTC" }
const failure = toLoadFailure(new Error("The API is down"))
const ENGINEER = Policy.grantsOf(["org:engineer"])
const MEMBER = Policy.grantsOf(["org:member"])
const ZONES = ["UTC", "Europe/Berlin", "America/New_York"]

type Step = (model: Model) => Message
const send =
	(message: Message): Step =>
	() =>
		message
const defaults = send(Message.ReadDefaults({ timeZone: "Europe/Berlin", nowMs: ONCALL_NOW, zones: ZONES }))
const members = send(Message.CompletedFetchMembers({ result: Result.succeed(oncallMembers) }))
const session = (grants: ReadonlyArray<Policy.Permission>) =>
	send(Message.CompletedFetchSession({ orgId: ORG, grants }))
const existing =
	(result: Result.Result<ReturnType<typeof checkoutSchedule>, typeof failure>): Step =>
	(model) =>
		Message.CompletedFetchExisting({ key: model.existing.key ?? "", result })
const overrides =
	(result: Result.Result<ReturnType<typeof checkoutOverrides>, typeof failure>): Step =>
	(model) =>
		Message.CompletedFetchOverrides({ key: model.overrides.key ?? "", result })
const addPerson = (key: string, index: number) =>
	send(
		Message.GotParticipantMenuMessage({
			key,
			message: { _tag: "ClickedItem", index, item: { kind: "Item", value: memberId(index) } },
		}),
	)
const layerText = (key: string, field: "name" | "handoffTime" | "lengthHours" | "startsAt", value: string) =>
	send(Message.ChangedLayerText({ key, field, value }))

const loaded: ReadonlyArray<Step> = [defaults, members, session(ENGINEER)]
const named: ReadonlyArray<Step> = [...loaded, send(Message.ChangedName({ value: "Checkout primary" }))]
const staffed: ReadonlyArray<Step> = [...named, addPerson("l0", 0), addPerson("l0", 1), addPerson("l0", 2)]
const SAVED = checkoutSchedule(ONCALL_NOW)
const EDIT = { scheduleId: schedulePublicId(1) }
const edited: ReadonlyArray<Step> = [...loaded, existing(Result.succeed(SAVED))]

type Search = Model["search"]

/** Each state: its name, the route's search and the steps from entry. */
const STATES: ReadonlyArray<readonly [string, Search, ReadonlyArray<Step>]> = [
	["entry", {}, []],
	["new", {}, loaded],
	[
		"members-failed",
		{},
		[
			defaults,
			session(ENGINEER),
			send(Message.CompletedFetchMembers({ result: Result.fail("Clerk is down") })),
		],
	],
	["errors", {}, [...loaded, layerText("l0", "startsAt", "1969-01-01T09:00"), send(Message.ClickedSave())]],
	["staffed", {}, staffed],
	[
		"moved",
		{},
		[
			...staffed,
			send(
				Message.ClickedMoveParticipant({
					key: "l0",
					userId: Schema.decodeSync(UserId)(memberId(2)),
					direction: "up",
				}),
			),
		],
	],
	[
		"two-layers",
		{},
		[
			...staffed,
			send(Message.ClickedAddLayer()),
			layerText("l1", "name", "Weekend backup"),
			send(Message.PickedRotation({ key: "l1", rotation: "custom" })),
			layerText("l1", "lengthHours", "12"),
			addPerson("l1", 3),
			send(Message.PickedRotation({ key: "l0", rotation: "daily" })),
		],
	],
	[
		"windows",
		{},
		[
			...staffed,
			send(Message.ClickedAddRestriction({ key: "l0" })),
			send(Message.ClickedAddRestriction({ key: "l0" })),
			send(Message.ClickedAddRestriction({ key: "l0" })),
			send(
				Message.ChangedRestrictionTime({
					key: "l0",
					restrictionKey: "r1",
					edge: "end",
					value: "06:00",
				}),
			),
			send(
				Message.ChangedRestrictionTime({
					key: "l0",
					restrictionKey: "r2",
					edge: "end",
					value: "18:00",
				}),
			),
			send(
				Message.ChangedRestrictionTime({
					key: "l0",
					restrictionKey: "r3",
					edge: "start",
					value: "1",
				}),
			),
			send(Message.ToggledRestrictionDay({ key: "l0", restrictionKey: "r1", weekday: "sat" })),
		],
	],
	[
		"preview-moved",
		{},
		[...staffed, send(Message.ClickedPreviewNext()), send(Message.PickedPreviewRange({ days: "28" }))],
	],
	["saving", {}, [...staffed, send(Message.ClickedSave())]],
	[
		"save-failed",
		{},
		[
			...staffed,
			send(Message.ClickedSave()),
			send(Message.CompletedSave({ result: Result.fail(failure) })),
		],
	],
	["member", {}, [defaults, session(MEMBER)]],
	["edit-loading", EDIT, loaded],
	["edit-failed", EDIT, [...loaded, existing(Result.fail(failure))]],
	["edit-loaded", EDIT, [...edited, overrides(Result.succeed(checkoutOverrides(ONCALL_NOW)))]],
	["edit-overrides-loading", EDIT, edited],
	["edit-overrides-failed", EDIT, [...edited, overrides(Result.fail(failure))]],
	[
		"edit-save-failed",
		EDIT,
		[
			...edited,
			overrides(Result.succeed([])),
			send(Message.ClickedSave()),
			send(Message.CompletedSave({ result: Result.fail(failure) })),
		],
	],
	["edit-member", EDIT, [defaults, members, session(MEMBER), existing(Result.succeed(SAVED))]],
]

const modelOf = (search: Search, list: ReadonlyArray<Step>): Model =>
	Arr.reduce(
		list,
		init({ _tag: "AlertsScheduleNew", search }, context).model,
		(model, step) => update(model, step(model), context).model,
	)

describe("schedule form baselines", () => {
	it.each(STATES)("draws %s", async (name, search, list) => {
		const html = await foldkitHtml<Message>((h) => view(modelOf(search, list), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})

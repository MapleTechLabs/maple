// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit schedule form drew before it was removed
// (`__parity__/<state>.html`, written while both pages rendered the same markup).
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import { ORG } from "../../../../page/kit/alert-test-rows"
import {
	checkoutOverrides,
	checkoutSchedule,
	memberId,
	ONCALL_NOW,
	oncallMembers,
	schedulePublicId,
} from "../../../../page/alerts/shared/oncall-test-fixtures"
import { emptyForm, type Form } from "../../../../page/alerts/shared/schedule-draft"
import type { ScheduleFormModel } from "./def"
import { addLayer, addParticipant, addRestriction, editLayer, editRestriction, swapIndex } from "./edit"
import {
	type ScheduleFormAnswers,
	scheduleFormFixtureLayer,
	scheduleFormFixtureProps,
	seededScheduleForm,
} from "./fixtures"

const failure = toLoadFailure(new Error("The API is down"))
const ENGINEER = Policy.grantsOf(["org:engineer"])
const MEMBER = Policy.grantsOf(["org:member"])
const ZONES = ["UTC", "Europe/Berlin", "America/New_York"]
const SAVED = checkoutSchedule(ONCALL_NOW)
const EDIT = { scheduleId: schedulePublicId(1) }

const loaded: ScheduleFormAnswers = {
	zone: "Europe/Berlin",
	zones: ZONES,
	members: Effect.succeed(oncallMembers),
	grants: ENGINEER,
}
const clock: Partial<ScheduleFormModel> = { nowMs: ONCALL_NOW, openedAtMs: ONCALL_NOW }

type Edit = (form: Form) => Form
const formOf = (...edits: ReadonlyArray<Edit>): Form =>
	Arr.reduce(edits, emptyForm("Europe/Berlin", ONCALL_NOW), (form, edit) => edit(form))
const person =
	(key: string, index: number): Edit =>
	(form) =>
		addParticipant(form, key, memberId(index))
const layer =
	(key: string, edit: (layer: Form["layers"][number]) => Form["layers"][number]): Edit =>
	(form) =>
		editLayer(form, key, edit)
const window =
	(restrictionKey: string, edit: Parameters<typeof editRestriction>[3]): Edit =>
	(form) =>
		editRestriction(form, "l0", restrictionKey, edit)

const named: Edit = (form) => ({ ...form, name: "Checkout primary" })
const STAFFED = formOf(named, person("l0", 0), person("l0", 1), person("l0", 2))
const seed = (form: Form, fields: Partial<ScheduleFormModel> = {}) => ({ ...clock, form, ...fields })

type State = Readonly<{
	answers: ScheduleFormAnswers
	search?: { readonly scheduleId?: string }
	seed?: Partial<ScheduleFormModel>
}>

const STATES: ReadonlyArray<readonly [string, State]> = [
	["entry", { answers: {} }],
	["new", { answers: loaded, seed: clock }],
	["members-failed", { answers: { ...loaded, members: Effect.fail("Clerk is down") }, seed: clock }],
	[
		"errors",
		{
			answers: loaded,
			seed: seed(
				formOf(
					layer("l0", (draft) => ({ ...draft, startsAt: "1969-01-01T09:00", startsAtMs: null })),
				),
				{ isShowingErrors: true },
			),
		},
	],
	["staffed", { answers: loaded, seed: seed(STAFFED) }],
	[
		"moved",
		{
			answers: loaded,
			seed: seed(
				editLayer(STAFFED, "l0", (draft) => ({
					...draft,
					participants: swapIndex(draft.participants, (id) => id === memberId(2), "up"),
				})),
			),
		},
	],
	[
		"two-layers",
		{
			answers: loaded,
			seed: seed(
				Arr.reduce(
					[
						(form: Form) => addLayer(form, ONCALL_NOW),
						layer("l1", (draft) => ({
							...draft,
							name: "Weekend backup",
							rotation: "custom",
							lengthHours: "12",
						})),
						person("l1", 3),
						layer("l0", (draft) => ({ ...draft, rotation: "daily" })),
					],
					STAFFED,
					(form, edit) => edit(form),
				),
			),
		},
	],
	[
		"windows",
		{
			answers: loaded,
			seed: seed(
				Arr.reduce(
					[
						(form: Form) => addRestriction(form, "l0"),
						(form: Form) => addRestriction(form, "l0"),
						(form: Form) => addRestriction(form, "l0"),
						window("r1", (restriction) => ({ ...restriction, endTime: "06:00" })),
						window("r2", (restriction) => ({ ...restriction, endTime: "18:00" })),
						window("r3", (restriction) => ({ ...restriction, startTime: "1" })),
						window("r1", (restriction) => ({
							...restriction,
							weekdays: [...restriction.weekdays, "sat"],
						})),
					],
					STAFFED,
					(form, edit) => edit(form),
				),
			),
		},
	],
	["preview-moved", { answers: loaded, seed: seed(STAFFED, { previewWeekOffset: 1, previewRange: "28" }) }],
	["saving", { answers: loaded, seed: seed(STAFFED, { isSaving: true, isShowingErrors: true }) }],
	[
		"save-failed",
		{ answers: loaded, seed: seed(STAFFED, { saveFailure: failure, isShowingErrors: true }) },
	],
	["member", { answers: { ...loaded, grants: MEMBER }, seed: clock }],
	["edit-loading", { answers: loaded, search: EDIT, seed: clock }],
	["edit-failed", { answers: { ...loaded, existing: Effect.fail(failure) }, search: EDIT, seed: clock }],
	[
		"edit-loaded",
		{
			answers: {
				...loaded,
				existing: Effect.succeed(SAVED),
				overrides: Effect.succeed(checkoutOverrides(ONCALL_NOW)),
			},
			search: EDIT,
			seed: clock,
		},
	],
	[
		"edit-overrides-loading",
		{ answers: { ...loaded, existing: Effect.succeed(SAVED) }, search: EDIT, seed: clock },
	],
	[
		"edit-overrides-failed",
		{
			answers: { ...loaded, existing: Effect.succeed(SAVED), overrides: Effect.fail(failure) },
			search: EDIT,
			seed: clock,
		},
	],
	[
		"edit-save-failed",
		{
			answers: { ...loaded, existing: Effect.succeed(SAVED), overrides: Effect.succeed([]) },
			search: EDIT,
			seed: { ...clock, saveFailure: failure, isShowingErrors: true },
		},
	],
	[
		"edit-member",
		{
			answers: { ...loaded, grants: MEMBER, existing: Effect.succeed(SAVED) },
			search: EDIT,
			seed: clock,
		},
	],
]

describe("schedule form parity", () => {
	it.each(STATES)("draws %s", async (name, state) => {
		const html = await componentHtml(
			seededScheduleForm(state.seed ?? {}),
			scheduleFormFixtureProps(ORG, state.search ?? {}, state.answers),
			scheduleFormFixtureLayer(state.answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})

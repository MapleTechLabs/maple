// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect } from "effect"
import { defineNativePage } from "../../native/island"
import { scheduleFormPageSpec } from "../../native/pages/alerts/schedule-form"
import type { ScheduleFormModel } from "../../native/pages/alerts/schedule-form/def"
import {
	addParticipant,
	addRestriction,
	editLayer,
	editRestriction,
} from "../../native/pages/alerts/schedule-form/edit"
import {
	type ScheduleFormAnswers,
	scheduleFormIslandFixturePage,
} from "../../native/pages/alerts/schedule-form/fixtures"
import {
	checkoutOverrides,
	checkoutSchedule,
	memberId,
	ONCALL_NOW,
	oncallMembers,
	schedulePublicId,
} from "../../native/model/alerts/shared/oncall-test-fixtures"
import { emptyForm, type Form, formFromSchedule } from "../../native/model/alerts/shared/schedule-draft"
import { AppRoute } from "../../route"
import type { LabData } from "../lab-state"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/schedule-form?item=<state>&data=worst`: the on-call schedule form (Effect UI) inside the real
// shell, over fixtures. `gaps` is weeknights only, `early` a rotation already under way, `override` a
// saved schedule whose overrides fill a gap, `invalid` a tried save, `member` lacks the right.

const ITEMS = ["new", "covered", "gaps", "early", "override", "edit", "invalid", "error", "member"] as const
type Item = (typeof ITEMS)[number]

const SAVED = checkoutSchedule(ONCALL_NOW)
const isEdit = (item: Item) => item === "edit" || item === "override"
const WORST_NAME = "Checkout primary for the EU payments cluster, weekdays and the long weekend handoffs"

const answersOf = (item: Item): ScheduleFormAnswers => {
	const answers: ScheduleFormAnswers = {
		zone: "Europe/Berlin",
		zones: ["UTC", "America/New_York", "Europe/Berlin", "Asia/Tokyo"],
		members: Effect.succeed(oncallMembers),
		grants: Policy.grantsOf([item === "member" ? "org:member" : "org:engineer"]),
	}
	return isEdit(item)
		? {
				...answers,
				existing: Effect.succeed(SAVED),
				overrides: Effect.succeed(checkoutOverrides(ONCALL_NOW)),
			}
		: answers
}

type Edit = (form: Form) => Form
const people =
	(...indexes: ReadonlyArray<number>): Edit =>
	(form) =>
		Arr.reduce(indexes, form, (current, index) => addParticipant(current, "l0", memberId(index)))

const formOf = (item: Item, data: LabData): Form | null => {
	const named = {
		...emptyForm("Europe/Berlin", ONCALL_NOW),
		name: data === "worst" ? WORST_NAME : "Checkout primary",
	}
	const edits = (...list: ReadonlyArray<Edit>) => Arr.reduce(list, named, (form, edit) => edit(form))
	switch (item) {
		case "new":
			return named
		case "covered":
			return edits(people(0, 1, 2))
		case "gaps":
			return edits(people(0, 1), (form) => addRestriction(form, "l0"))
		case "early":
			return edits(people(0, 1), (form) =>
				editLayer(form, "l0", (layer) => ({
					...layer,
					rotation: "daily",
					startsAt: "2026-11-08T09:00",
					startsAtMs: null,
				})),
			)
		case "override": {
			// Weeknights only, so the override visibly fills part of a gap.
			const saved = formFromSchedule(SAVED)
			return addRestriction(
				{ ...saved, layers: Arr.filter(saved.layers, (layer) => layer.key === "l0") },
				"l0",
			)
		}
		case "invalid":
			return edits(
				(form) => addRestriction(form, "l0"),
				(form) =>
					editRestriction(form, "l0", "r1", (restriction) => ({ ...restriction, weekdays: [] })),
			)
		case "error":
			return edits(people(0, 1))
		case "edit":
		case "member":
			return null
	}
}

const seedOf = (item: Item, data: LabData): Partial<ScheduleFormModel> => ({
	nowMs: ONCALL_NOW,
	openedAtMs: ONCALL_NOW,
	form: formOf(item, data),
	isShowingErrors: item === "invalid" || item === "error",
	saveFailure:
		item === "error"
			? toLoadFailure(new Error("Omar Haddad is no longer a member of this organization."))
			: null,
})

export const lab = nativeShellLab("Schedule form", {
	path: "/lab/schedule-form",
	items: ITEMS,
	route: AppRoute.AlertsScheduleNew({ search: {} }),
	orgId: "org_lab_schedule_form",
	page: (item, data) =>
		defineNativePage(
			"AlertsScheduleNew",
			scheduleFormIslandFixturePage(answersOf(item), seedOf(item, data)),
			{
				...scheduleFormPageSpec,
				// The edit states read the route the edit link opens.
				props: (route, envelope) => ({
					search: isEdit(item) ? { scheduleId: schedulePublicId(1) } : route.search,
					...envelope,
					// The grants come from the session, as with Clerk.
					context: { ...envelope.context, requiresSession: true },
				}),
			},
		),
})

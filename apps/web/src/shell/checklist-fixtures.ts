import type * as Policy from "@maple/domain/policy"
import type { V2OnboardingChecklist, V2OnboardingChecklistStep } from "@maple/domain/http/v2"
import { Number as Num, DateTime, Array as Arr } from "effect"

// The reward pill's fixtures: one checklist per status, read at `NOW_MS`.

/** 2026-10-19T10:00:00Z. */
export const NOW_MS = 1_792_404_000_000
const HOUR = 3_600_000

const step = (
	id: V2OnboardingChecklistStep["id"],
	title: string,
	completed: boolean,
	optional = false,
	href = "/settings/billing",
): V2OnboardingChecklistStep => ({
	object: "onboarding_checklist_step",
	id,
	title,
	completed,
	href,
	optional,
})

export const checklistOf = (
	status: V2OnboardingChecklist["status"],
	done: ReadonlyArray<boolean>,
	deadlineInMs = Num.sum(Num.multiply(17, HOUR), Num.multiply(42, 60_000)),
): V2OnboardingChecklist => {
	const steps = [
		step("add_card", "Add a card", done[0] ?? false),
		step("send_telemetry", "Send your first telemetry", done[1] ?? false, false, "/settings/ingestion"),
		step("connect_github", "Connect GitHub", done[2] ?? false, false, "/sources/new?integration=github"),
		step("review_pull_requests", "Review pull requests", done[5] ?? false, true, "/code-review/settings"),
		step("create_alert_rule", "Turn on Maple AI Alerts", done[3] ?? false, false, "/alerts/smart"),
		step("invite_teammate", "Invite a teammate", done[4] ?? false, true, "/settings/members"),
	]
	const required = Arr.filter(steps, (entry) => !entry.optional)
	return {
		object: "onboarding_checklist",
		status,
		reward_amount_usd: 30,
		deadline_at: DateTime.formatIso(DateTime.makeUnsafe(Num.sum(NOW_MS, deadlineInMs))),
		claimed_at: status === "claimed" ? DateTime.formatIso(DateTime.makeUnsafe(NOW_MS)) : null,
		completed_count: Arr.filter(required, (entry) => entry.completed).length,
		total_count: required.length,
		steps,
	}
}

/** What the pill draws from, beside the checklist itself. */
export type ChecklistState = Readonly<{
	name: string
	checklist: V2OnboardingChecklist
	grants: ReadonlyArray<typeof Policy.PermissionName.Type>
	isSeen: boolean
	isOpen: boolean
	isJustClaimed: boolean
	isClaimPending: boolean
	claimError: string | null
}>

const ADMIN: ReadonlyArray<typeof Policy.PermissionName.Type> = ["billing:manage"]
const ALL_DONE = [true, true, true, true, false]
const base = {
	grants: ADMIN,
	isSeen: true,
	isOpen: false,
	isJustClaimed: false,
	isClaimPending: false,
	claimError: null,
}

export const CHECKLIST_STATES: ReadonlyArray<ChecklistState> = [
	{ ...base, name: "in-progress", checklist: checklistOf("in_progress", [true, true]) },
	{ ...base, name: "pointer", checklist: checklistOf("in_progress", [true]), isSeen: false },
	{
		...base,
		name: "in-progress-open",
		checklist: checklistOf("in_progress", [true, false, true]),
		isOpen: true,
	},
	{ ...base, name: "claimable", checklist: checklistOf("claimable", ALL_DONE) },
	{ ...base, name: "claimable-open", checklist: checklistOf("claimable", ALL_DONE), isOpen: true },
	{
		...base,
		name: "claimable-member",
		checklist: checklistOf("claimable", ALL_DONE),
		isOpen: true,
		grants: [],
	},
	{
		...base,
		name: "claim-pending",
		checklist: checklistOf("claimable", ALL_DONE),
		isOpen: true,
		isClaimPending: true,
	},
	{
		...base,
		name: "claim-failed",
		checklist: checklistOf("claimable", ALL_DONE),
		isOpen: true,
		claimError: "Something went wrong",
	},
	{
		...base,
		name: "just-claimed",
		checklist: checklistOf("claimed", ALL_DONE),
		isOpen: true,
		isJustClaimed: true,
	},
	{ ...base, name: "expired", checklist: checklistOf("in_progress", [true], -HOUR) },
	{ ...base, name: "claimed-earlier", checklist: checklistOf("claimed", ALL_DONE) },
]

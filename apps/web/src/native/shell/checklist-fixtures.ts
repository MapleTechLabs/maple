import type { PermissionName } from "@maple/domain/policy"
import type { V2OnboardingChecklist, V2OnboardingChecklistStep } from "@maple/domain/http/v2"
import { Array as Arr } from "effect"

// The reward pill's fixtures: one checklist per status, read at `NOW_MS`.

export const NOW_MS = Date.parse("2026-10-19T10:00:00.000Z")
const HOUR = 3_600_000

const step = (
	id: string,
	title: string,
	completed: boolean,
	optional = false,
): V2OnboardingChecklistStep => ({
	object: "onboarding_checklist_step",
	id,
	title,
	completed,
	href: "/settings/billing",
	optional,
})

export const checklistOf = (
	status: V2OnboardingChecklist["status"],
	done: ReadonlyArray<boolean>,
	deadlineInMs = 17 * HOUR + 42 * 60_000,
): V2OnboardingChecklist => {
	const steps = [
		step("add_card", "Add a card", done[0] ?? false),
		step("send_telemetry", "Send your first telemetry", done[1] ?? false),
		step("connect_github", "Connect GitHub", done[2] ?? false),
		step("create_alert_rule", "Create an alert with a destination", done[3] ?? false),
		step("invite_teammate", "Invite a teammate", done[4] ?? false, true),
	]
	const required = Arr.filter(steps, (entry) => !entry.optional)
	return {
		object: "onboarding_checklist",
		status,
		reward_amount_usd: 30,
		deadline_at: new Date(NOW_MS + deadlineInMs).toISOString(),
		claimed_at: status === "claimed" ? new Date(NOW_MS).toISOString() : null,
		completed_count: Arr.filter(required, (entry) => entry.completed).length,
		total_count: required.length,
		steps,
	}
}

/** What the pill draws from, beside the checklist itself. */
export type ChecklistState = Readonly<{
	name: string
	checklist: V2OnboardingChecklist
	grants: ReadonlyArray<PermissionName>
	isSeen: boolean
	isOpen: boolean
	isJustClaimed: boolean
	isClaimPending: boolean
	claimError: string | null
}>

const ALL_DONE = [true, true, true, true, false]
const base = {
	grants: ["billing:manage"] as ReadonlyArray<PermissionName>,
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

import { expect, it } from "vitest"
import {
	emptyOnboardingChecklistInputs,
	evaluateOnboardingChecklist,
	ONBOARDING_CHECKLIST_STEP_IDS,
	ONBOARDING_REWARD_WINDOW_MS,
	type OnboardingChecklistInputs,
} from "./onboarding-checklist"
import { Array as Arr, Option } from "effect"

const CREATED = Date.parse("2026-07-27T00:00:00.000Z")
const NOW = CREATED + 6 * 60 * 60 * 1000

const allDone: OnboardingChecklistInputs = {
	orgCreatedAtMs: CREATED,
	rewardClaimedAtMs: null,
	cardAdded: true,
	telemetryPresent: true,
	githubConnected: true,
	prReviewEnabled: true,
	alertRuleCount: 1,
	alertDestinationCount: 1,
	memberCount: 2,
	mcpKeyUsed: true,
	supportChannelAvailable: true,
	supportChannelCreated: true,
}

it("evaluateOnboardingChecklist", () => {
	{
		// always reports every step, in order
		const report = evaluateOnboardingChecklist(
			{
				...emptyOnboardingChecklistInputs({ orgCreatedAtMs: CREATED, rewardClaimedAtMs: null }),
				supportChannelAvailable: true,
			},
			NOW,
		)
		expect.soft(Arr.map(report.steps, (step) => step.id)).toEqual([...ONBOARDING_CHECKLIST_STEP_IDS])
		expect.soft(report.status).toBe("in_progress")
		expect.soft(report.completedCount).toBe(0)
		expect.soft(report.totalCount).toBe(5)
		expect.soft(report.deadlineAtMs).toBe(CREATED + ONBOARDING_REWARD_WINDOW_MS)
	}

	// is claimable only when every step is done inside the window
	expect.soft(evaluateOnboardingChecklist(allDone, NOW).status).toBe("claimable")
	expect
		.soft(evaluateOnboardingChecklist({ ...allDone, mcpKeyUsed: false }, NOW).status)
		.toBe("in_progress")
	// The card is the first step: the reward discounts a paid plan, and the trial has none.
	expect.soft(evaluateOnboardingChecklist({ ...allDone, cardAdded: false }, NOW).status).toBe("in_progress")

	{
		// treats the deadline itself as inside the window
		const deadline = CREATED + ONBOARDING_REWARD_WINDOW_MS
		expect.soft(evaluateOnboardingChecklist(allDone, deadline).status).toBe("claimable")
		expect.soft(evaluateOnboardingChecklist(allDone, deadline + 1).status).toBe("expired")
	}
	{
		// keeps the reward window open for 14 days
		const DAY_MS = 24 * 60 * 60 * 1000
		expect.soft(evaluateOnboardingChecklist(allDone, CREATED + 13 * DAY_MS).status).toBe("claimable")
		expect.soft(evaluateOnboardingChecklist(allDone, CREATED + 15 * DAY_MS).status).toBe("expired")
	}
	{
		// expires an org whose age is unknown rather than rewarding it
		const report = evaluateOnboardingChecklist({ ...allDone, orgCreatedAtMs: null }, NOW)
		expect.soft(report.status).toBe("expired")
		expect.soft(report.deadlineAtMs).toBeNull()
	}
	{
		// keeps a claim final even after the window closes
		const claimedAt = CREATED + 60_000
		const report = evaluateOnboardingChecklist(
			{ ...allDone, rewardClaimedAtMs: claimedAt },
			CREATED + 10 * ONBOARDING_REWARD_WINDOW_MS,
		)
		expect.soft(report.status).toBe("claimed")
		expect.soft(report.claimedAtMs).toBe(claimedAt)
	}
	{
		// needs both a rule and a destination for the alert step
		const step = (inputs: OnboardingChecklistInputs) =>
			Option.getOrUndefined(
				Arr.findFirst(
					evaluateOnboardingChecklist(inputs, NOW).steps,
					(s) => s.id === "create_alert_rule",
				),
			)?.completed
		expect.soft(step({ ...allDone, alertDestinationCount: 0 })).toBe(false)
		expect.soft(step({ ...allDone, alertRuleCount: 0 })).toBe(false)
		expect.soft(step({ ...allDone, alertRuleCount: 0, alertDestinationCount: 0, smartAlertsDestinationCount: 1 })).toBe(
			true,
		)
		expect.soft(step(allDone)).toBe(true)
	}
	{
		// counts a teammate only beyond the founding member
		const step = (memberCount: number) =>
			Option.getOrUndefined(
				Arr.findFirst(
					evaluateOnboardingChecklist({ ...allDone, memberCount }, NOW).steps,
					(s) => s.id === "invite_teammate",
				),
			)?.completed
		expect.soft(step(1)).toBe(false)
		expect.soft(step(2)).toBe(true)
	}
	{
		// offers code review right after GitHub, completed once a repository is reviewed, never required
		const ids = Arr.map(evaluateOnboardingChecklist(allDone, NOW).steps, (s) => s.id)
		expect.soft(ids.indexOf("review_pull_requests")).toBe(ids.indexOf("connect_github") + 1)
		const off = evaluateOnboardingChecklist({ ...allDone, prReviewEnabled: false }, NOW)
		expect
			.soft(Arr.findFirst(off.steps, (s) => s.id === "review_pull_requests"))
			.toEqual(Option.some({ id: "review_pull_requests", completed: false, optional: true }))
		expect.soft(off.status).toBe("claimable")
	}
	{
		// shows the Slack step only where channels can be created, and never requires it
		const ids = (inputs: OnboardingChecklistInputs) =>
			Arr.map(evaluateOnboardingChecklist(inputs, NOW).steps, (s) => s.id)
		expect.soft(ids({ ...allDone, supportChannelAvailable: false })).not.toContain("join_slack_channel")
		expect.soft(ids(allDone).at(-1)).toBe("join_slack_channel")
		const withoutChannel = evaluateOnboardingChecklist({ ...allDone, supportChannelCreated: false }, NOW)
		expect.soft(withoutChannel.status).toBe("claimable")
		expect.soft(withoutChannel.totalCount).toBe(5)
	}
})

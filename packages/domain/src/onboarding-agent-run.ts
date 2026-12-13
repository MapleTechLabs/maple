// A coding agent's onboarding run: the dashboard mints a handoff code, the agent signs the CLI in
// with it and reports each setup stage, and the connect step shows those stages live.
// Self-reported by the agent: progress only, never the basis of a reward or a permission.

import { imul } from "@maple/math"
import { Number as Num, Array as Arr, Schema } from "effect"
import { HttpTaggedError } from "./http/error-policy"

/** The stages in the order the setup guide walks them. */
export const ONBOARDING_AGENT_STAGES = [
	"connect_agent",
	"analyze_project",
	"instrument_app",
	"send_verification",
	"receive_verification",
	"prepare_production",
] as const
export const OnboardingAgentStage = Schema.Literals(ONBOARDING_AGENT_STAGES)
export type OnboardingAgentStage = (typeof ONBOARDING_AGENT_STAGES)[number]

/** What an agent may report for a stage. */
export const OnboardingAgentReportedStatus = Schema.Literals([
	"active",
	"waiting",
	"completed",
	"skipped",
	"failed",
])
export type OnboardingAgentReportedStatus = typeof OnboardingAgentReportedStatus.Type

/** A stage's status as stored: `pending` until the agent first reports it. */
export const OnboardingAgentStageStatus = Schema.Literals([
	"pending",
	"active",
	"waiting",
	"completed",
	"skipped",
	"failed",
])
export type OnboardingAgentStageStatus = typeof OnboardingAgentStageStatus.Type

export const OnboardingAgentRunStatus = Schema.Literals([
	"waiting_for_agent",
	"in_progress",
	"completed",
	"failed",
	"expired",
])
export type OnboardingAgentRunStatus = typeof OnboardingAgentRunStatus.Type

/**
 * How long the handoff code signs a CLI in. Longer than a typed device login's 15 minutes: the
 * prompt often waits in an agent's chat while the user does something else, and the code is single use.
 */
export const ONBOARDING_HANDOFF_TTL_MS = Num.multiply(Num.multiply(60, 60), 1000)
/**
 * The handoff experiment: `handoff` orgs get a code in the agent prompt (live progress), `control`
 * orgs the same prompt without one. Compare the arms on `first_data_received`.
 */
export const OnboardingHandoffArm = Schema.Literals(["handoff", "control"])
export type OnboardingHandoffArm = typeof OnboardingHandoffArm.Type

/** Share of hosted orgs in the `handoff` arm. Raise to 100 once the comparison is in. */
export const ONBOARDING_HANDOFF_ROLLOUT_PERCENT = 50

/** 32-bit FNV-1a of the org id's UTF-8 bytes, out of 100: an org stays in one arm, and analysts can recompute it. */
const orgBucket = (orgId: string): number =>
	Num.remainder(
		Arr.reduce(
			Array.from(new TextEncoder().encode(orgId)),
			0x811c9dc5,
			(hash, byte) => imul(hash ^ byte, 0x01000193) >>> 0,
		),
		100,
	)

/** The org's arm of the handoff experiment. */
export const onboardingHandoffArm = (
	orgId: string,
	percent: number = ONBOARDING_HANDOFF_ROLLOUT_PERCENT,
): OnboardingHandoffArm => (orgBucket(orgId) < percent ? "handoff" : "control")

/** How long a run takes reports. An agent setup that outlives a day starts a new run. */
export const ONBOARDING_AGENT_RUN_TTL_MS = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)
export const ONBOARDING_AGENT_NOTE_MAX = 200
/** A reported `service.name`: any printable text (spaces and Unicode too), no control characters. */
export const ONBOARDING_SERVICE_NAME_PATTERN = /^[^\p{Cc}\p{Cf}]+$/u
export const ONBOARDING_SERVICE_NAME_MAX = 120
export const ONBOARDING_AGENT_SERVICES_MAX = 20

export const OnboardingAgentStageRecord = Schema.Struct({
	stage: OnboardingAgentStage,
	status: OnboardingAgentStageStatus,
	note: Schema.NullOr(Schema.String),
	updatedAt: Schema.NullOr(Schema.Number),
})
export type OnboardingAgentStageRecord = typeof OnboardingAgentStageRecord.Type

export const emptyOnboardingAgentStages = (): ReadonlyArray<OnboardingAgentStageRecord> =>
	Arr.map(ONBOARDING_AGENT_STAGES, (stage) => ({ stage, status: "pending", note: null, updatedAt: null }))

export class OnboardingAgentRunNotFoundError extends HttpTaggedError<OnboardingAgentRunNotFoundError>()(
	"@maple/http/errors/OnboardingAgentRunNotFoundError",
	{ message: Schema.String },
	{
		status: 404,
		code: "onboarding_agent_run_not_found",
		title: "No onboarding run",
		message:
			"You have no agent onboarding run. Copy the agent prompt from Maple's connect step to start one.",
		retry: "never",
		recovery: "none",
		exposure: "public_message",
	},
) {}

/** The run finished, failed or expired: the agent stops reporting. */
export class OnboardingAgentRunClosedError extends HttpTaggedError<OnboardingAgentRunClosedError>()(
	"@maple/http/errors/OnboardingAgentRunClosedError",
	{ message: Schema.String, status: OnboardingAgentRunStatus },
	{
		status: 409,
		code: "onboarding_agent_run_closed",
		title: "Onboarding run is closed",
		message: "This onboarding run is finished. Stop sending progress updates.",
		retry: "never",
		recovery: "none",
		exposure: "public_message",
	},
) {}

export class OnboardingAgentRunRateLimitedError extends HttpTaggedError<OnboardingAgentRunRateLimitedError>()(
	"@maple/http/errors/OnboardingAgentRunRateLimitedError",
	{ message: Schema.String },
	{
		status: 429,
		code: "onboarding_agent_run_rate_limited",
		title: "Too many agent prompts",
		message: "Too many agent prompts were copied in a short time. Wait a minute and copy it again.",
		retry: "backoff",
		recovery: "retry",
		exposure: "public_message",
	},
) {}

export class OnboardingAgentRunUnavailableError extends HttpTaggedError<OnboardingAgentRunUnavailableError>()(
	"@maple/http/errors/OnboardingAgentRunUnavailableError",
	{ message: Schema.String, operation: Schema.String, cause: Schema.Defect() },
	{
		status: 503,
		code: "onboarding_agent_run_unavailable",
		title: "Onboarding runs are temporarily unavailable",
		message: "Onboarding runs are temporarily unavailable. Retry in a few seconds.",
		retry: "backoff",
		recovery: "retry",
		exposure: "redacted",
	},
) {}

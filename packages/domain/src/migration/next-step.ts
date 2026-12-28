// Whose turn it is in a migration, worked out from its facts. The only place that decides it: the
// dashboard words the code for the person, the MCP status tool words it for the agent.

import { Array as Arr, Number as Num, Option, Schema } from "effect"
import {
	MIGRATION_AGENT_QUIET_MS,
	MIGRATION_CHECK_AFTER_MS,
	MIGRATION_LIVE_CHECK_MS,
	MIGRATION_NOTHING_ARRIVED_MS,
	MIGRATION_SERVICE_SILENT_MS,
	type MigrationAdapterKind,
	type MigrationImportState,
	type MigrationLiveSince,
	type MigrationPullRequestPurpose,
	type MigrationPullRequestState,
	type MigrationScope,
	type MigrationStep,
	type MigrationToolSignal,
	type MigrationToolState,
} from "./model"

/** `person` acts, `agent` or `maple` works, `wait` needs only time, `problem` is stuck, `done` is over. */
export const MigrationTurn = Schema.Literals(["person", "agent", "maple", "wait", "problem", "done"])
export type MigrationTurn = typeof MigrationTurn.Type

const HOUR_MS = 3_600_000

export const MIGRATION_NEXT_STEP_CODES = [
	"copy_prompt",
	"waiting_for_agent",
	"code_expired",
	"agent_quiet",
	"agent_stuck",
	"answer_questions",
	"finding_tools",
	"needs_access",
	"reading_tools",
	"writing_adapter",
	"no_tool_found",
	"preparing_pull_request",
	"pull_request_closed",
	"merge_pull_request",
	"waiting_for_data",
	"nothing_arrived",
	"services_going_live",
	"choose_history",
	"add_card",
	"uploading",
	"waiting_for_last_day",
	"importing",
	"import_paused",
	"import_failed",
	"service_silent",
	"waiting_to_check",
	"start_check",
	"checking",
	"waiting_for_rest",
	"turn_on_alerts",
	"review_check",
	"offer_removal",
	"merge_removal",
	"finished",
	"stopped",
] as const
export const MigrationNextStepCode = Schema.Literals(MIGRATION_NEXT_STEP_CODES)
export type MigrationNextStepCode = typeof MigrationNextStepCode.Type

export interface MigrationFacts {
	/** When the newest unused code runs out, or null when none was made. */
	readonly codeExpiresAt: number | null
	readonly connectedAt: number | null
	readonly agentLastSeenAt: number | null
	readonly isStuck: boolean
	/** What moves. Null until the person told their agent. */
	readonly scope: MigrationScope | null
	readonly tools: ReadonlyArray<{
		readonly name: string
		readonly state: MigrationToolState
		readonly adapter: MigrationAdapterKind
	}>
	/** The agent said it has looked at every tool. */
	readonly readFinishedAt: number | null
	/** Oldest first. */
	readonly pullRequests: ReadonlyArray<{
		readonly purpose: MigrationPullRequestPurpose
		readonly state: MigrationPullRequestState
		readonly stateChangedAt: number
	}>
	/** Services that are part of the move, without the ones left out. */
	readonly services: ReadonlyArray<{ readonly service: string; readonly liveSince: number | null }>
	/** A person went on to the history before every service was live. */
	readonly liveContinuedAt: number | null
	/** A tool that was read still hands out something Maple can import. */
	readonly hasHistory: boolean
	/** When a person started the import. */
	readonly importApprovedAt: number | null
	readonly importState: MigrationImportState
	/** Days the agent can send now and has not sent completely. */
	readonly daysToUpload: number
	/** When the next of the days that are not over yet can be sent, or null when none is left. */
	readonly nextDayAt: number | null
	/** Files ready to import and not imported yet. A file of a day still being sent does not count. */
	readonly filesToImport: number
	/** The import is done and brought at least one day. */
	readonly hasImportedHistory: boolean
	/** The history is larger than the plan or trial takes. */
	readonly needsCard: boolean
	readonly checkStartedAt: number | null
	readonly checkFinishedAt: number | null
	/** When the last item can be compared, while each one left waits for a day of its live data. */
	readonly restReadyAt: number | null
	/** Alerts that match their original and are still off. */
	readonly alertsReadyToTurnOn: number
	/** When a person chose which of them to turn on. */
	readonly alertsDecidedAt: number | null
	/** Items the check left for a person: they differ, or have no equal in Maple. */
	readonly leftToReview: number
	readonly reviewedAt: number | null
	readonly finishedAt: number | null
	readonly stoppedAt: number | null
}

export interface MigrationNextStep {
	readonly step: MigrationStep
	readonly turn: MigrationTurn
	readonly code: MigrationNextStepCode
	/** The tool or service the code is about. */
	readonly subject: string | null
	/** When the wait ends, for the codes that only need time. */
	readonly until: number | null
}

const next = (
	step: MigrationStep,
	turn: MigrationTurn,
	code: MigrationNextStepCode,
	about: { readonly subject?: string; readonly until?: number } = {},
): MigrationNextStep => ({
	step,
	turn,
	code,
	subject: about.subject ?? null,
	until: about.until ?? null,
})

/** The first of a service's signals to arrive. */
export const serviceLiveSince = (live: MigrationLiveSince): number | null => {
	const known = Arr.getSomes(Arr.map([live.traces, live.logs, live.metrics], Option.fromNullOr))
	return Arr.isReadonlyArrayNonEmpty(known) ? Arr.min(known, Num.Order) : null
}

/** The services that are part of the move: all but the ones left out. */
export const movingServices = (
	services: ReadonlyArray<{
		readonly service: string
		readonly skipped: boolean
		readonly liveSince: MigrationLiveSince
	}>,
): MigrationFacts["services"] =>
	Arr.map(
		Arr.filter(services, (service) => !service.skipped),
		(service) => ({ service: service.service, liveSince: serviceLiveSince(service.liveSince) }),
	)

const liveTimes = (services: MigrationFacts["services"]) =>
	Arr.getSomes(Arr.map(services, (service) => Option.fromNullOr(service.liveSince)))

/** The first live data of any service: from here on both tools hold the same data. */
export const firstLiveAt = (services: MigrationFacts["services"]): number | null => {
	const live = liveTimes(services)
	return Arr.isReadonlyArrayNonEmpty(live) ? Arr.min(live, Num.Order) : null
}

/** When the last service went live. */
export const lastLiveAt = (services: MigrationFacts["services"]): number | null => {
	const live = liveTimes(services)
	return Arr.isReadonlyArrayNonEmpty(live) ? Arr.max(live, Num.Order) : null
}

/** The start of the first full hour at or after `at`: old tools show their numbers by the hour. */
const nextFullHour = (at: number): number => {
	const past = Num.remainder(at, HOUR_MS)
	return past === 0 ? at : Num.sum(Num.subtract(at, past), HOUR_MS)
}

/**
 * When data can be compared, counted from the last service that went live: after its first full hour
 * when both tools also hold the history, else after a day.
 */
export const comparableAt = (liveAt: number, hasHistory: boolean): number =>
	hasHistory
		? Num.sum(nextFullHour(liveAt), MIGRATION_LIVE_CHECK_MS)
		: Num.sum(liveAt, MIGRATION_CHECK_AFTER_MS)

/** When the check can start. Null while no service is live. */
export const checkReadyAt = (
	facts: Pick<MigrationFacts, "services" | "hasImportedHistory">,
): number | null => {
	const liveAt = lastLiveAt(facts.services)
	return liveAt === null ? null : comparableAt(liveAt, facts.hasImportedHistory)
}

const connectStep = (facts: MigrationFacts, now: number): MigrationNextStep => {
	if (facts.codeExpiresAt === null) return next("connect", "person", "copy_prompt")
	return facts.codeExpiresAt > now
		? next("connect", "wait", "waiting_for_agent", { until: facts.codeExpiresAt })
		: next("connect", "problem", "code_expired")
}

/** `code` while the agent works, unless it has gone quiet. */
const agentWorks = (
	facts: MigrationFacts,
	now: number,
	step: MigrationStep,
	code: MigrationNextStepCode,
	subject?: string,
): MigrationNextStep => {
	const seen = facts.agentLastSeenAt ?? facts.connectedAt ?? now
	return Num.subtract(now, seen) > MIGRATION_AGENT_QUIET_MS
		? next(step, "problem", "agent_quiet")
		: next(step, "agent", code, subject === undefined ? {} : { subject })
}

const findStep = (facts: MigrationFacts, now: number): MigrationNextStep => {
	const blocked = Arr.findFirst(facts.tools, (tool) => tool.state === "needs_access")
	if (Option.isSome(blocked)) {
		return next("find", "person", "needs_access", { subject: blocked.value.name })
	}
	const reading = Arr.findFirst(facts.tools, (tool) => tool.state === "reading")
	if (Option.isNone(reading)) return agentWorks(facts, now, "find", "finding_tools")
	return agentWorks(
		facts,
		now,
		"find",
		reading.value.adapter === "written" ? "writing_adapter" : "reading_tools",
		reading.value.name,
	)
}

const pullRequestsOf = (
	facts: Pick<MigrationFacts, "pullRequests">,
	purpose: MigrationPullRequestPurpose,
	state: MigrationPullRequestState,
) =>
	Arr.filter(
		facts.pullRequests,
		(pullRequest) => pullRequest.purpose === purpose && pullRequest.state === state,
	)

/** The person merges what is open. The subject says how many are left when there are several. */
const mergeStep = (facts: MigrationFacts, step: MigrationStep): MigrationNextStep | null => {
	const open = pullRequestsOf(facts, "send", "open").length
	return open === 0
		? null
		: next(step, "person", "merge_pull_request", open === 1 ? {} : { subject: `${open}` })
}

/** Before any live data: the pull requests decide. */
const firstDataStep = (facts: MigrationFacts, now: number): MigrationNextStep => {
	const merge = mergeStep(facts, "live")
	if (merge !== null) return merge
	const merged = Arr.map(
		pullRequestsOf(facts, "send", "merged"),
		(pullRequest) => pullRequest.stateChangedAt,
	)
	if (Arr.isReadonlyArrayNonEmpty(merged)) {
		return Num.subtract(now, Arr.max(merged, Num.Order)) > MIGRATION_NOTHING_ARRIVED_MS
			? next("live", "problem", "nothing_arrived")
			: next("live", "maple", "waiting_for_data")
	}
	return Arr.isReadonlyArrayNonEmpty(pullRequestsOf(facts, "send", "closed"))
		? next("live", "problem", "pull_request_closed")
		: agentWorks(facts, now, "live", "preparing_pull_request")
}

/** The first service that still sends nothing two hours after the first one did, with no pull request left to merge. */
export const silentServiceOf = (
	facts: Pick<MigrationFacts, "services" | "pullRequests">,
	now: number,
): string | null => {
	const liveAt = firstLiveAt(facts.services)
	const missing = Arr.findFirst(facts.services, (service) => service.liveSince === null)
	return liveAt !== null &&
		Option.isSome(missing) &&
		Num.subtract(now, liveAt) > MIGRATION_SERVICE_SILENT_MS &&
		pullRequestsOf(facts, "send", "open").length === 0
		? missing.value.service
		: null
}

const isMissingService = (facts: MigrationFacts) =>
	facts.scope !== "history" && Arr.some(facts.services, (service) => service.liveSince === null)

const silentStep = (facts: MigrationFacts, step: MigrationStep, now: number): MigrationNextStep | null => {
	const service = silentServiceOf(facts, now)
	return service === null ? null : next(step, "problem", "service_silent", { subject: service })
}

/** Until every service is live, or a person goes on without the last ones. */
const liveStep = (facts: MigrationFacts, now: number): MigrationNextStep | null => {
	if (facts.scope === "history") return null
	if (firstLiveAt(facts.services) === null) return firstDataStep(facts, now)
	if (!isMissingService(facts) || facts.liveContinuedAt !== null || facts.importApprovedAt !== null)
		return null
	return (
		mergeStep(facts, "live") ??
		silentStep(facts, "live", now) ??
		next("live", "maple", "services_going_live")
	)
}

/** Whether a tool hands out something Maple can import. */
export const offersHistory = (tool: {
	readonly state: MigrationToolState
	readonly signals: ReadonlyArray<MigrationToolSignal>
}): boolean =>
	tool.state === "read" &&
	Arr.some(
		tool.signals,
		({ unavailable, days, records }) => unavailable === null && days !== 0 && records !== 0,
	)

/** Until the history is in. Null once there is nothing left to do here. */
const historyStep = (facts: MigrationFacts, now: number): MigrationNextStep | null => {
	if (facts.scope === "live") return null
	if (facts.importApprovedAt === null && facts.hasHistory)
		return next("history", "person", "choose_history")
	const isMissing = isMissingService(facts)
	const merge = isMissing ? mergeStep(facts, "history") : null
	const silent = isMissing ? silentStep(facts, "history", now) : null
	// A service that went live late adds days to a finished import. Not once the check has begun.
	const hasMore =
		facts.importState === "done" &&
		facts.checkStartedAt === null &&
		(facts.filesToImport > 0 || facts.daysToUpload > 0 || facts.nextDayAt !== null)
	const state = hasMore ? "running" : facts.importState
	if (state !== "done" && facts.needsCard) return next("history", "problem", "add_card")
	switch (state) {
		case "failed":
			return next("history", "problem", "import_failed")
		case "paused":
			return next("history", "wait", "import_paused")
		case "waiting":
		case "running":
			if (facts.filesToImport > 0) return next("history", "maple", "importing")
			if (facts.daysToUpload > 0) return agentWorks(facts, now, "history", "uploading")
			if (merge !== null || silent !== null) return merge ?? silent
			if (isMissing) return next("history", "maple", "services_going_live")
			return facts.nextDayAt === null
				? next("history", "maple", "importing")
				: next("history", "wait", "waiting_for_last_day", { until: facts.nextDayAt })
		case "done":
			if (merge !== null || silent !== null) return merge ?? silent
			return isMissing && facts.checkStartedAt === null
				? next("history", "maple", "services_going_live")
				: null
	}
}

const checkStep = (facts: MigrationFacts, now: number): MigrationNextStep | null => {
	if (facts.checkFinishedAt === null) {
		// Without live data there is only the history to compare, and that is in.
		const readyAt =
			facts.checkStartedAt !== null || facts.scope === "history" ? null : checkReadyAt(facts)
		if (readyAt !== null && now < readyAt) {
			return next("check", "wait", "waiting_to_check", { until: readyAt })
		}
		if (facts.checkStartedAt === null) return next("check", "person", "start_check")
		if (facts.restReadyAt === null) return agentWorks(facts, now, "check", "checking")
		if (now < facts.restReadyAt) {
			return next("check", "wait", "waiting_for_rest", { until: facts.restReadyAt })
		}
		// The agent ended its turn for the wait, so it takes the person to go on.
		return (facts.agentLastSeenAt ?? 0) < facts.restReadyAt
			? next("check", "person", "start_check")
			: agentWorks(facts, now, "check", "checking")
	}
	// An alert on a service that sends nothing to Maple would never fire.
	if (facts.scope !== "history" && facts.alertsReadyToTurnOn > 0 && facts.alertsDecidedAt === null) {
		return next("check", "person", "turn_on_alerts")
	}
	return facts.leftToReview > 0 && facts.reviewedAt === null
		? next("check", "person", "review_check")
		: null
}

/** The old tools are out of the code: a removal is merged and none is left open. */
export const isRemovalMerged = (pullRequests: MigrationFacts["pullRequests"]): boolean => {
	const removals = Arr.filter(pullRequests, (pullRequest) => pullRequest.purpose === "remove")
	return (
		Arr.some(removals, (pullRequest) => pullRequest.state === "merged") &&
		!Arr.some(removals, (pullRequest) => pullRequest.state === "open")
	)
}

const removeStep = (facts: MigrationFacts): MigrationNextStep => {
	// The code never sent to Maple, so the old tools stay in it.
	if (facts.scope === "history") return next("check", "done", "finished")
	if (Arr.isReadonlyArrayNonEmpty(pullRequestsOf(facts, "remove", "open"))) {
		return next("remove", "person", "merge_removal")
	}
	return isRemovalMerged(facts.pullRequests)
		? next("remove", "done", "finished")
		: next("remove", "person", "offer_removal")
}

const isUnread = (tool: MigrationFacts["tools"][number]) => tool.state !== "read" && tool.state !== "skipped"

const openStep = (facts: MigrationFacts, now: number): MigrationNextStep => {
	if (facts.connectedAt === null) return connectStep(facts, now)
	if (facts.scope === null) return next("find", "person", "answer_questions")
	// A tool still being read comes first, also while the import of another one runs.
	if (facts.readFinishedAt === null || Arr.some(facts.tools, isUnread)) return findStep(facts, now)
	if (Arr.every(facts.tools, (tool) => tool.state === "skipped") && firstLiveAt(facts.services) === null) {
		return next("find", "problem", "no_tool_found")
	}
	return liveStep(facts, now) ?? historyStep(facts, now) ?? checkStep(facts, now) ?? removeStep(facts)
}

/**
 * What the person has to do anyway stays, such as a merge. A step without them would say that nothing
 * is needed while their agent asks for help. They paused the import themselves, and can go on there.
 */
const givesWayToBlocker = ({ turn, code }: MigrationNextStep): boolean =>
	turn === "agent" ||
	turn === "maple" ||
	(turn === "wait" && code !== "import_paused") ||
	code === "agent_quiet" ||
	code === "answer_questions"

export const nextStepOf = (facts: MigrationFacts, now: number): MigrationNextStep => {
	if (facts.finishedAt !== null) return next("remove", "done", "finished")
	const current = openStep(facts, now)
	if (facts.stoppedAt !== null) return next(current.step, "done", "stopped")
	return facts.isStuck && givesWayToBlocker(current)
		? next(current.step, "problem", "agent_stuck")
		: current
}

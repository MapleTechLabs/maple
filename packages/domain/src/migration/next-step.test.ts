import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { MIGRATION_NEXT_STEP_CODES, type MigrationFacts, movingServices, nextStepOf } from "./next-step"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const NOW = Date.parse("2026-12-12T12:00:00Z")

const started: MigrationFacts = {
	codeExpiresAt: NOW + HOUR,
	connectedAt: null,
	agentLastSeenAt: null,
	isStuck: false,
	scope: "both",
	tools: [],
	readFinishedAt: null,
	pullRequests: [],
	services: [],
	liveContinuedAt: null,
	hasHistory: true,
	importApprovedAt: NOW - HOUR,
	importState: "waiting",
	daysToUpload: 0,
	nextDayAt: null,
	filesToImport: 0,
	needsCard: false,
	hasImportedHistory: false,
	checkStartedAt: null,
	checkFinishedAt: null,
	restReadyAt: null,
	alertsReadyToTurnOn: 0,
	alertsDecidedAt: null,
	leftToReview: 0,
	reviewedAt: null,
	finishedAt: null,
	stoppedAt: null,
}
const connected: MigrationFacts = { ...started, connectedAt: NOW - HOUR, agentLastSeenAt: NOW }
const sentry = { name: "Sentry", state: "read", adapter: "ready" } as const
const planned: MigrationFacts = {
	...connected,
	tools: [sentry],
	readFinishedAt: NOW - HOUR,
	services: [
		{ service: "web", liveSince: null },
		{ service: "api", liveSince: null },
	],
}
const sendPullRequest = (state: "open" | "merged" | "closed", ago = 0) => ({
	pullRequests: [{ purpose: "send", state, stateChangedAt: NOW - ago } as const],
})
const live = (ago: number): MigrationFacts => ({
	...planned,
	...sendPullRequest("merged", ago + MINUTE),
	services: [
		{ service: "web", liveSince: NOW - ago },
		{ service: "api", liveSince: NOW - ago },
	],
})
const imported = (ago: number): MigrationFacts => ({ ...live(ago), importState: "done" })
const comparing: MigrationFacts = {
	...imported(5 * HOUR),
	hasImportedHistory: true,
	checkStartedAt: NOW - 4 * HOUR,
}
const checked: MigrationFacts = {
	...imported(30 * HOUR),
	checkStartedAt: NOW - HOUR,
	checkFinishedAt: NOW - MINUTE,
}

const oneMissing = {
	services: [
		{ service: "web", liveSince: NOW - HOUR },
		{ service: "api", liveSince: null },
	],
}
const historyOnly: MigrationFacts = {
	...connected,
	scope: "history",
	tools: [sentry],
	readFinishedAt: NOW - HOUR,
	importApprovedAt: null,
}

const cases: ReadonlyArray<readonly [string, MigrationFacts, string, string, string]> = [
	["no code yet", { ...started, codeExpiresAt: null }, "connect", "person", "copy_prompt"],
	["code copied", started, "connect", "wait", "waiting_for_agent"],
	["code ran out", { ...started, codeExpiresAt: NOW - 1 }, "connect", "problem", "code_expired"],
	[
		"the person has not said what moves",
		{ ...connected, scope: null },
		"find",
		"person",
		"answer_questions",
	],
	["just connected", connected, "find", "agent", "finding_tools"],
	["agent silent", { ...connected, agentLastSeenAt: NOW - 21 * MINUTE }, "find", "problem", "agent_quiet"],
	[
		"needs a key",
		{ ...connected, agentLastSeenAt: NOW - HOUR, tools: [{ ...sentry, state: "needs_access" }] },
		"find",
		"person",
		"needs_access",
	],
	["reading", { ...connected, tools: [{ ...sentry, state: "reading" }] }, "find", "agent", "reading_tools"],
	[
		"writing an adapter",
		{ ...connected, tools: [{ name: "Honeycomb", state: "reading", adapter: "written" }] },
		"find",
		"agent",
		"writing_adapter",
	],
	["stuck", { ...connected, isStuck: true }, "find", "problem", "agent_stuck"],
	[
		"stuck while Maple waits for a service",
		{
			...live(HOUR),
			isStuck: true,
			services: [
				{ service: "web", liveSince: NOW - HOUR },
				{ service: "api", liveSince: null },
			],
		},
		"history",
		"problem",
		"agent_stuck",
	],
	[
		"stuck a day before the check",
		{ ...imported(3 * HOUR), isStuck: true },
		"check",
		"problem",
		"agent_stuck",
	],
	[
		"stuck while the import is paused",
		{ ...live(HOUR), importState: "paused", isStuck: true },
		"history",
		"wait",
		"import_paused",
	],
	["nothing found", { ...connected, readFinishedAt: NOW }, "find", "problem", "no_tool_found"],
	["plan ready", planned, "live", "agent", "preparing_pull_request"],
	["pull request open", { ...planned, ...sendPullRequest("open") }, "live", "person", "merge_pull_request"],
	[
		"pull request closed",
		{ ...planned, ...sendPullRequest("closed") },
		"live",
		"problem",
		"pull_request_closed",
	],
	["merged", { ...planned, ...sendPullRequest("merged") }, "live", "maple", "waiting_for_data"],
	[
		"nothing came",
		{ ...planned, ...sendPullRequest("merged", HOUR) },
		"live",
		"problem",
		"nothing_arrived",
	],
	[
		"some services live, the history not started",
		{ ...live(HOUR), ...oneMissing, importApprovedAt: null },
		"live",
		"maple",
		"services_going_live",
	],
	[
		"went on without the last service",
		{ ...live(HOUR), ...oneMissing, importApprovedAt: null, liveContinuedAt: NOW },
		"history",
		"person",
		"choose_history",
	],
	[
		"all live, the history not started",
		{ ...live(HOUR), importApprovedAt: null },
		"history",
		"person",
		"choose_history",
	],
	[
		"all live, nothing to import",
		{ ...live(HOUR), importApprovedAt: null, hasHistory: false, importState: "done" },
		"check",
		"wait",
		"waiting_to_check",
	],
	[
		"live data only",
		{ ...imported(30 * HOUR), scope: "live", importApprovedAt: null },
		"check",
		"person",
		"start_check",
	],
	["history only: no pull request is asked for", historyOnly, "history", "person", "choose_history"],
	[
		"history only, started",
		{ ...historyOnly, importApprovedAt: NOW, daysToUpload: 3 },
		"history",
		"agent",
		"uploading",
	],
	[
		"history only, imported: nothing to wait for",
		{ ...historyOnly, importApprovedAt: NOW, importState: "done" },
		"check",
		"person",
		"start_check",
	],
	[
		"history only, checked: alerts would never fire, and the old tools stay",
		{
			...historyOnly,
			importApprovedAt: NOW,
			importState: "done",
			checkStartedAt: NOW,
			checkFinishedAt: NOW,
			alertsReadyToTurnOn: 3,
		},
		"check",
		"done",
		"finished",
	],
	["the check left something", { ...checked, leftToReview: 2 }, "check", "person", "review_check"],
	[
		"looked at what was left",
		{ ...checked, leftToReview: 2, reviewedAt: NOW },
		"remove",
		"person",
		"offer_removal",
	],
	["live, all sent", { ...live(HOUR), importState: "running" }, "history", "maple", "importing"],
	["live, days missing", { ...live(HOUR), daysToUpload: 3 }, "history", "agent", "uploading"],
	[
		"the day of the switch is not over, also with a silent agent",
		{ ...live(HOUR), nextDayAt: NOW + HOUR, agentLastSeenAt: NOW - 5 * HOUR },
		"history",
		"wait",
		"waiting_for_last_day",
	],
	[
		"days missing before the day of the switch",
		{ ...live(HOUR), nextDayAt: NOW + HOUR, daysToUpload: 2 },
		"history",
		"agent",
		"uploading",
	],
	[
		"a silent service while the day of the switch is not over",
		{
			...live(3 * HOUR),
			nextDayAt: NOW + HOUR,
			services: [
				{ service: "web", liveSince: NOW - 3 * HOUR },
				{ service: "api", liveSince: null },
			],
		},
		"history",
		"problem",
		"service_silent",
	],
	[
		"the day a late service brought to a finished import",
		{ ...imported(3 * HOUR), nextDayAt: NOW + HOUR },
		"history",
		"wait",
		"waiting_for_last_day",
	],
	[
		"files come first",
		{ ...live(HOUR), daysToUpload: 3, filesToImport: 2 },
		"history",
		"maple",
		"importing",
	],
	[
		"one service missing",
		{
			...live(HOUR),
			services: [
				{ service: "web", liveSince: NOW - HOUR },
				{ service: "api", liveSince: null },
			],
		},
		"history",
		"maple",
		"services_going_live",
	],
	["no card", { ...live(HOUR), needsCard: true }, "history", "problem", "add_card"],
	["paused", { ...live(HOUR), importState: "paused" }, "history", "wait", "import_paused"],
	["failed", { ...live(HOUR), importState: "failed" }, "history", "problem", "import_failed"],
	[
		"a service stays silent",
		{
			...imported(3 * HOUR),
			services: [
				{ service: "web", liveSince: NOW - 3 * HOUR },
				{ service: "api", liveSince: null },
			],
		},
		"history",
		"problem",
		"service_silent",
	],
	[
		"the import is done before the last service is live",
		{ ...imported(HOUR), ...oneMissing, hasImportedHistory: true },
		"history",
		"maple",
		"services_going_live",
	],
	["a day to go", imported(3 * HOUR), "check", "wait", "waiting_to_check"],
	["a day later", imported(25 * HOUR), "check", "person", "start_check"],
	[
		"an hour to go with the history in Maple",
		{ ...imported(HOUR / 2), hasImportedHistory: true },
		"check",
		"wait",
		"waiting_to_check",
	],
	[
		"an hour later with the history in Maple",
		{ ...imported(HOUR), hasImportedHistory: true },
		"check",
		"person",
		"start_check",
	],
	[
		"the rest waits for a day of its data, also with a silent agent",
		{ ...comparing, restReadyAt: NOW + HOUR, agentLastSeenAt: NOW - 5 * HOUR },
		"check",
		"wait",
		"waiting_for_rest",
	],
	[
		"the rest can be compared and the agent is gone",
		{ ...comparing, restReadyAt: NOW - HOUR, agentLastSeenAt: NOW - 5 * HOUR },
		"check",
		"person",
		"start_check",
	],
	[
		"the agent is back for the rest",
		{ ...comparing, restReadyAt: NOW - HOUR },
		"check",
		"agent",
		"checking",
	],
	[
		"days missing after a late service",
		{ ...imported(3 * HOUR), daysToUpload: 1 },
		"history",
		"agent",
		"uploading",
	],
	[
		"files left after a late service",
		{ ...imported(3 * HOUR), filesToImport: 1 },
		"history",
		"maple",
		"importing",
	],
	[
		"a card for the days of a late service",
		{ ...imported(3 * HOUR), filesToImport: 1, needsCard: true },
		"history",
		"problem",
		"add_card",
	],
	[
		"days missing once the check has begun",
		{ ...imported(25 * HOUR), daysToUpload: 1, checkStartedAt: NOW },
		"check",
		"agent",
		"checking",
	],
	[
		"another tool needs a key while the import runs",
		{
			...live(HOUR),
			filesToImport: 2,
			tools: [sentry, { ...sentry, name: "Datadog", state: "needs_access" }],
		},
		"find",
		"person",
		"needs_access",
	],
	["checking", { ...imported(25 * HOUR), checkStartedAt: NOW }, "check", "agent", "checking"],
	["alerts off", { ...checked, alertsReadyToTurnOn: 4 }, "check", "person", "turn_on_alerts"],
	[
		"alerts decided",
		{ ...checked, alertsReadyToTurnOn: 4, alertsDecidedAt: NOW },
		"remove",
		"person",
		"offer_removal",
	],
	["all good", checked, "remove", "person", "offer_removal"],
	[
		"removal open",
		{ ...checked, pullRequests: [{ purpose: "remove", state: "open", stateChangedAt: NOW }] },
		"remove",
		"person",
		"merge_removal",
	],
	["finished", { ...checked, finishedAt: NOW }, "remove", "done", "finished"],
	["stopped", { ...connected, stoppedAt: NOW }, "find", "done", "stopped"],
]

describe("nextStepOf", () => {
	it.each(cases)("%s", (_name, facts, step, turn, code) => {
		expect(nextStepOf(facts, NOW)).toMatchObject({ step, turn, code })
	})

	it("covers every code", () => {
		const seen = new Set(Arr.map(cases, ([, , , , code]) => code))
		expect(Arr.filter(MIGRATION_NEXT_STEP_CODES, (code) => !seen.has(code))).toEqual([])
	})

	it("names the tool it is about", () => {
		const facts: MigrationFacts = { ...connected, tools: [{ ...sentry, state: "needs_access" }] }
		expect(nextStepOf(facts, NOW).subject).toBe("Sentry")
	})

	it("says when the check can start", () => {
		expect(nextStepOf(imported(3 * HOUR), NOW).until).toBe(NOW + 21 * HOUR)
		// One full hour after the switch: 11:30 is followed by the hour from 12:00 to 13:00.
		const withHistory = { ...imported(HOUR / 2), hasImportedHistory: true }
		expect(nextStepOf(withHistory, NOW).until).toBe(NOW + HOUR)
	})

	it("says when the last day can be sent", () => {
		expect(nextStepOf({ ...live(HOUR), nextDayAt: NOW + HOUR }, NOW).until).toBe(NOW + HOUR)
	})

	it("waits a day after the last service that went live", () => {
		const facts: MigrationFacts = {
			...imported(30 * HOUR),
			services: [
				{ service: "web", liveSince: NOW - 30 * HOUR },
				{ service: "api", liveSince: NOW - 4 * HOUR },
			],
		}
		expect(nextStepOf(facts, NOW)).toMatchObject({ code: "waiting_to_check", until: NOW + 20 * HOUR })
	})

	describe("with several pull requests", () => {
		const send = (...states: ReadonlyArray<"open" | "merged" | "closed">): MigrationFacts => ({
			...planned,
			pullRequests: Arr.map(states, (state) => ({ purpose: "send", state, stateChangedAt: NOW })),
		})
		it.each([
			["one left", send("open", "merged"), "merge_pull_request", null],
			["two left", send("open", "merged", "open"), "merge_pull_request", "2"],
			["the rest merged", send("merged", "closed"), "waiting_for_data", null],
			["all closed", send("closed", "closed"), "pull_request_closed", null],
		] as const)("%s", (_name, facts, code, subject) => {
			expect(nextStepOf(facts, NOW)).toMatchObject({ code, subject })
		})

		it("asks for the open one before it calls a service silent", () => {
			const facts: MigrationFacts = {
				...send("merged", "open"),
				importState: "done",
				services: [
					{ service: "web", liveSince: NOW - 3 * HOUR },
					{ service: "api", liveSince: null },
				],
			}
			expect(nextStepOf(facts, NOW)).toMatchObject({ step: "history", code: "merge_pull_request" })
		})

		it("is not finished while a removal is open", () => {
			const facts: MigrationFacts = {
				...checked,
				pullRequests: [
					{ purpose: "remove", state: "open", stateChangedAt: NOW },
					{ purpose: "remove", state: "merged", stateChangedAt: NOW },
				],
			}
			expect(nextStepOf(facts, NOW)).toMatchObject({ code: "merge_removal" })
		})
	})

	it("moves on after a merged removal", () => {
		const facts: MigrationFacts = {
			...checked,
			pullRequests: [{ purpose: "remove", state: "merged", stateChangedAt: NOW }],
		}
		expect(nextStepOf(facts, NOW)).toMatchObject({ turn: "done", code: "finished" })
	})
})

describe("movingServices", () => {
	it("leaves out skipped ones and takes each one's first signal", () => {
		const none = { traces: null, logs: null, metrics: null }
		expect(
			movingServices([
				{ service: "web", skipped: false, liveSince: { traces: 20, logs: 10, metrics: null } },
				{ service: "api", skipped: false, liveSince: none },
				{ service: "old", skipped: true, liveSince: { ...none, logs: 5 } },
			]),
		).toEqual([
			{ service: "web", liveSince: 10 },
			{ service: "api", liveSince: null },
		])
	})
})

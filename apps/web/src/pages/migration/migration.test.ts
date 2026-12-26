import { MIGRATION_NEXT_STEP_CODES } from "@maple/domain/migration/next-step"
import { MIGRATION_SIDEBAR_AFTER_MS } from "@maple/domain/migration/model"
import { isoTimestamp } from "@maple/domain/http/v2"
import { MigrationId } from "@maple/primitives"
import { Array as Arr, DateTime, Duration, Number as Num, Option } from "effect"
import { describe, expect, it } from "vitest"
import {
	importedShare,
	importProgress,
	openPrompt,
	openStepOf,
	pollEvery,
	sidebarBadge,
	stepPosition,
	stepsBeside,
	toolTabs,
	trailSteps,
	usageOf,
	withPeriods,
} from "./derive"
import { MIGRATION_AT, MIGRATION_NOW } from "./fixture-migration"
import {
	amountLabel,
	historyOptions,
	keptNote,
	listOf,
	pullRequestNumber,
	pullRequestRepository,
	shownPeriod,
	totalUsageLabel,
	usageLabel,
} from "./format"
import { migrationPrompt, promptSentence } from "./prompt"
import { markOf } from "./ToolMark"
import { differenceLabel } from "./view-sheets"
import { nowText } from "./words"

const CLOCK = { nowMs: MIGRATION_NOW, timeZone: "UTC" }

const DEC_18 = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-18T09:00:00Z"))

const textAt = (code: (typeof MIGRATION_NEXT_STEP_CODES)[number]) =>
	nowText(code, code === "copy_prompt" ? null : MIGRATION_AT[code], CLOCK)

/** A fixture's history row of one signal. */
const logsOf = (migration: (typeof MIGRATION_AT)[keyof typeof MIGRATION_AT]) =>
	Option.getOrThrow(Arr.findFirst(migration.history, (row) => row.signal === "logs"))

describe("the words for a next step", () => {
	it.each(MIGRATION_NEXT_STEP_CODES)("%s says what happens, in the page's own voice", (code) => {
		const { title, detail, rows } = textAt(code)
		const words = Arr.join(
			[title, detail ?? "", ...Arr.flatMap(rows, (row) => [row.title, row.detail])],
			" ",
		)
		expect(title).not.toBe("")
		expect(words).not.toMatch(/[–—!]|\bfree\b|import price/iu)
	})

	it("offers a way on in every step that waits for the person or is stuck", () => {
		const stuck = Arr.filter(MIGRATION_NEXT_STEP_CODES, (code) => {
			const turn = code === "copy_prompt" ? "person" : MIGRATION_AT[code].next_step.turn
			// The questions are in the agent's own chat.
			if (code === "answer_questions") return false
			const { main, rows } = textAt(code)
			return (turn === "person" || turn === "problem") && main === null && rows.length === 0
		})
		expect(stuck).toEqual([])
	})

	it("sends the person to the agent's chat for its questions", () => {
		expect(textAt("answer_questions").detail).toContain("in its chat")
	})

	it("asks for the access to several tools at once", () => {
		const migration = MIGRATION_AT.needs_access
		const { title, main, rows } = nowText(
			"needs_access",
			{
				...migration,
				tools: Arr.map(migration.tools, (tool, index) => ({
					...tool,
					state: "needs_access",
					access_url: index === 0 ? null : `https://old.example.test/${tool.id}`,
				})),
			},
			CLOCK,
		)
		expect(title).toBe(`Give your agent access to ${migration.tools.length} tools`)
		expect(main).toBeNull()
		expect(Arr.map(rows, (row) => row.title)).toEqual(Arr.map(migration.tools, (tool) => tool.name))
		// One without a page for its token can only be left out.
		expect(Arr.map(rows, (row) => row.action?._tag)).toEqual([
			"SkipTool",
			...Arr.map(Arr.drop(migration.tools, 1), () => "Link"),
		])
	})

	it("leaves a closed pull request out once another one waits", () => {
		const waiting = MIGRATION_AT.merge_pull_request
		const closed = Arr.map(waiting.pull_requests, (entry) => ({
			...entry,
			url: "https://github.com/acme/shop/pull/2180",
			state: "closed" as const,
		}))
		const replaced = { ...waiting, pull_requests: [...closed, ...waiting.pull_requests] }
		expect(nowText("merge_pull_request", replaced, CLOCK)).toEqual(textAt("merge_pull_request"))
	})

	it("lists only the services that send nothing yet, and goes on to a history there is", () => {
		const going = MIGRATION_AT.services_going_live
		const { title, main, rows } = nowText("services_going_live", going, CLOCK)
		expect(title).toBe("2 of 4 services send live data")
		expect(Arr.map(rows, (row) => row.title)).toEqual(["web", "email-worker"])
		expect(main).toMatchObject({ _tag: "Continue" })
		const first = Arr.map(going.services, (service, index) =>
			index === 0 ? service : { ...service, live_since: null },
		)
		expect(nowText("services_going_live", { ...going, services: first }, CLOCK).title).toBe(
			"1 of 4 services sends live data",
		)
		expect(nowText("services_going_live", { ...going, scope: "live" }, CLOCK).main).toBeNull()
	})

	it("names the price of the import, unless a size is unknown", () => {
		const choice = MIGRATION_AT.choose_history
		expect(textAt("choose_history").title).toMatch(/^Import your history for about \$\d+$/u)
		const history = Arr.map(choice.history, (row) => ({ ...row, usage_usd: null }))
		expect(nowText("choose_history", { ...choice, history }, CLOCK).title).toBe("Import your history")
	})

	it("lists every open pull request, each with its link and a way to say it is merged", () => {
		const plan = MIGRATION_AT.merge_pull_request
		const second = "https://git.example.com/web/changes/7"
		const { title, main, rows } = nowText(
			"merge_pull_request",
			{
				...plan,
				pull_requests: Arr.flatMap(plan.pull_requests, (entry) => [entry, { ...entry, url: second }]),
			},
			CLOCK,
		)
		expect(title).toBe("Merge to send live data to Maple")
		expect(main).toBeNull()
		expect(Arr.map(rows, (row) => row.title)).toEqual(["acme/shop", "git.example.com/web/changes/7"])
		expect(rows[1]).toMatchObject({
			action: { _tag: "Link", href: second },
			other: { _tag: "MarkMerged", url: second },
		})
	})

	it("says since when the agent is quiet, by the day once it is not today", () => {
		const quiet = MIGRATION_AT.agent_quiet
		expect(nowText("agent_quiet", quiet, CLOCK).title).toBe("Your agent has been quiet since 13:54")
		expect(
			nowText("agent_quiet", { ...quiet, agent_last_seen_at: isoTimestamp(DEC_18) }, CLOCK).title,
		).toBe("Your agent has been quiet since Dec 18")
	})

	it("says until when the last day of history is missing", () => {
		expect(textAt("waiting_for_last_day").note).toMatch(/^until .*15:00/)
	})

	it("offers to try again when the import failed, without a prompt", () => {
		expect(textAt("import_failed")).toMatchObject({ main: { _tag: "Resume" }, others: [] })
	})

	it("names the pull request that was merged, not a later one that was closed", () => {
		const arrived = MIGRATION_AT.nothing_arrived
		const pull_requests = Arr.flatMap(arrived.pull_requests, (entry) => [
			entry,
			{ ...entry, state: "closed" as const, url: "https://github.com/acme/shop/pull/2190" },
		])
		expect(nowText("nothing_arrived", { ...arrived, pull_requests }, CLOCK).detail).toContain(
			"Pull request #2184 was merged",
		)
	})

	it("says the old tools are out only when no removal is left open", () => {
		const { finished, merge_removal } = MIGRATION_AT
		expect(textAt("finished").detail).toContain("out of your code")
		const pull_requests = [...finished.pull_requests, ...merge_removal.pull_requests]
		expect(nowText("finished", { ...finished, pull_requests }, CLOCK).detail).toContain("still receive")
	})

	it("uses the agent's own words when it is stuck", () => {
		expect(textAt("agent_stuck")).toMatchObject({
			title: "Datadog refuses the log export",
			offersHelp: true,
		})
	})
})

describe("the prompt", () => {
	it("names the guide, the region's API and the code after one sentence", () => {
		expect(
			migrationPrompt(promptSentence({ _tag: "FixService", service: "billing" }), {
				code: "maple_mg_test",
				apiUrl: "https://api.eu.example.com",
			}),
		).toBe(
			Arr.join(
				[
					"Find out why the service billing sends nothing to Maple, and fix it.",
					"Follow https://maple.dev/migrate.md",
					"Maple API: https://api.eu.example.com",
					"Migration code: maple_mg_test",
				],
				"\n",
			),
		)
	})
})

describe("figures", () => {
	it("writes usage without false precision", () => {
		expect(Arr.map([null, 0, 0.4, 103.4, 1284], usageLabel)).toEqual([
			null,
			"$0",
			"Under $1",
			"$103",
			"$1,284",
		])
		expect(Arr.map([0, 0.4, 103.4], totalUsageLabel)).toEqual(["$0", "under $1", "about $103"])
	})

	it("writes events by count and telemetry by size", () => {
		const amount = { records: 2_000_000, bytes: 410_000_000_000 }
		expect(amountLabel("logs", amount)).toBe("410 GB")
		expect(amountLabel("events", amount)).toBe("2M")
		expect(amountLabel("logs", { records: null, bytes: null })).toBeNull()
	})

	it("offers periods up to what the tool still has", () => {
		const migration = MIGRATION_AT.merge_pull_request
		expect(Arr.map(historyOptions(migration, logsOf(migration)), (option) => option.label)).toEqual([
			"None",
			"7 days",
			"14 days",
			"30 days",
		])
	})

	it("ends the periods where Maple's own keeping ends, and says so", () => {
		const migration = MIGRATION_AT.merge_pull_request
		const row = { ...logsOf(migration), available_days: 90, kept_days: 14, selected_days: 90 as const }
		expect(Arr.map(historyOptions(migration, row), (option) => option.days)).toEqual([0, 7, 14])
		expect(shownPeriod(row)).toBe(14)
		expect(keptNote(row)).toBe("Maple keeps logs for 14 days.")
		expect(keptNote({ ...row, available_days: 14 })).toBeNull()
		expect(keptNote({ ...row, signal: "events", kept_days: 28 })).toBe(
			"Maple takes the last 28 days of product events.",
		)
	})

	it("offers only less once the import waits for a card", () => {
		const migration = {
			...MIGRATION_AT.importing,
			needs_card: true,
			history: Arr.map(MIGRATION_AT.importing.history, (row) => ({
				...row,
				selected_days: 14 as const,
			})),
		}
		expect(Arr.map(historyOptions(migration, logsOf(migration)), (option) => option.days)).toEqual([
			0, 7, 14,
		])
	})

	it("says how far Maple is from the old tool", () => {
		expect(differenceLabel(1000, 997)).toBe("0.3% lower")
		expect(differenceLabel(100_000, 100_001)).toBe("Under 0.1% higher")
		expect(differenceLabel(12, 12)).toBe("None")
		expect(differenceLabel(0, 3)).toBe("Only in Maple")
		expect(differenceLabel(-100, -50)).toBe("50% higher")
	})

	it("lists names and reads a pull request's number", () => {
		expect(listOf(["Sentry", "Datadog", "PostHog"])).toBe("Sentry, Datadog and PostHog")
		expect(pullRequestNumber("https://github.com/acme/shop/pull/2184")).toBe("#2184")
		expect(pullRequestNumber("https://git.example.com/acme/shop/pull/7")).toBeNull()
		expect(pullRequestRepository("https://github.com/acme/shop/pull/2184")).toBe("acme/shop")
	})
})

describe("what follows from a migration", () => {
	it("shows a changed period and its usage before the API answers", () => {
		const migration = MIGRATION_AT.merge_pull_request
		const changed = withPeriods(migration, { history_selection: { logs: 0 } })
		expect(changed.history_selection).toMatchObject({ logs: 0, traces: 30 })
		expect(logsOf(changed)).toMatchObject({ selected_days: 0, usage_usd: 0 })
		expect(usageOf(changed).total).toBeCloseTo(
			Num.subtract(usageOf(migration).total, logsOf(migration).usage_usd ?? 0),
		)
	})

	it("measures a row by what is settled, also where nobody counted it", () => {
		const row = {
			...logsOf(MIGRATION_AT.start_check),
			records: 100,
			imported_records: 60,
			cut_records: 30,
			refused_records: 10,
		}
		expect(importedShare(row)).toBe(1)
		expect(importedShare({ ...row, records: null, days: 10, uploaded_days: 5 })).toBe(0.5)
	})

	it("keeps the usage of what was imported when the history is lowered to nothing", () => {
		const migration = MIGRATION_AT.importing
		const history = Arr.map(migration.history, (row) => ({ ...row, days: 0, selected_days: 0 as const }))
		expect(usageOf(migration).total).toBeGreaterThan(0)
		expect(usageOf({ ...migration, history }).total).toBe(usageOf(migration).total)
	})

	it("keeps a prompt to copy by hand until the migration moved on", () => {
		const migration = MIGRATION_AT.waiting_for_agent
		const held = {
			prompt: "Migration code: maple_mg_test",
			promptFor: { migrationId: migration.id, code: "waiting_for_agent" },
		} as const
		expect(openPrompt(held, migration)).toBe(held.prompt)
		const another = MigrationId.make("0199b1c4-0000-7000-8000-000000000002")
		expect(openPrompt(held, { ...migration, id: another })).toBeNull()
		expect(openPrompt(held, MIGRATION_AT.finding_tools)).toBeNull()
		expect(openPrompt(held, MIGRATION_AT.code_expired)).toBeNull()
	})

	it("measures the import from nothing to everything", () => {
		expect(importProgress(MIGRATION_AT.merge_pull_request)).toBe(0)
		expect(importProgress(MIGRATION_AT.start_check)).toBe(1)
	})

	it("reads again quickly while something runs, slower while it waits, and never when it is over", () => {
		const seconds = (code: keyof typeof MIGRATION_AT) => {
			const every = pollEvery(MIGRATION_AT[code].next_step)
			return every === null ? null : Duration.toSeconds(every)
		}
		expect(seconds("importing")).toBeLessThan(seconds("merge_pull_request") ?? 0)
		expect(seconds("finished")).toBeNull()
		expect(seconds("stopped")).toBeNull()
	})

	it("marks the step it is stuck on", () => {
		const states = Arr.map(trailSteps(MIGRATION_AT.import_failed), (step) => step.state)
		expect(states).toEqual(["done", "done", "done", "blocked", "next"])
		expect(stepPosition(MIGRATION_AT.import_failed)).toBe("Step 4 of 5: History")
	})

	it("has only the steps of what moves, and none for the removal", () => {
		const choice = MIGRATION_AT.choose_history
		const labels = (scope: "live" | "history") =>
			Arr.map(trailSteps({ ...choice, scope }), (step) => step.label)
		expect(labels("history")).toEqual(["Connect", "Find tools", "History", "Check"])
		expect(labels("live")).toEqual(["Connect", "Find tools", "Live data", "Check"])
		const { offer_removal, stopped } = MIGRATION_AT
		expect(stepPosition(offer_removal)).toBeNull()
		const next_step = { ...stopped.next_step, step: "remove" as const }
		expect(stepPosition({ ...stopped, next_step })).toBeNull()
		expect(stepPosition(stopped)).toBe("Step 4 of 5: History")
	})

	it("shows a done step only while it is done, and only of its own migration", () => {
		const { choose_history: migration, needs_access } = MIGRATION_AT
		const openStep = { migrationId: migration.id, step: "live" } as const
		expect(openStepOf({ openStep }, migration)).toBe("live")
		expect(openStepOf({ openStep }, needs_access)).toBeNull()
		expect(openStepOf({ openStep }, { ...migration, scope: "history" })).toBeNull()
		expect(openStepOf({ openStep: { ...openStep, migrationId: "another" } }, migration)).toBeNull()
		expect(stepsBeside(migration, null)).toEqual({ previous: "live", next: null })
		expect(stepsBeside(migration, "connect")).toEqual({ previous: null, next: "find" })
	})

	it("says so when there was no history to import", () => {
		const migration = { ...MIGRATION_AT.start_check, import_approved_at: null }
		expect(trailSteps(migration)[3]).toMatchObject({ state: "done", answer: "No history" })
	})

	it("has a tab for each kind the agent reported about a tool", () => {
		const migration = MIGRATION_AT.writing_adapter
		const tabs = (tool: string) =>
			Arr.map(toolTabs(migration, tool), ({ label, count }) => `${label} ${count}`)
		expect(tabs("posthog")).toEqual(["Services 1", "Data 1", "Dashboards 12", "Feature flags 3"])
		expect(tabs("scout-apm")).toEqual(["Services 3", "Data 2"])
	})

	it("knows a tool by the name an agent chose for it, and no other tool", () => {
		expect(Arr.map(["sentry-eu", "grafana-loki", "loki", "new-relic", "scout-apm"], markOf)).toEqual([
			"sentry",
			"grafana",
			"grafana",
			"newrelic",
			null,
		])
	})

	it("keeps a finished migration in the sidebar for a week", () => {
		const { finished, merge_pull_request, stopped } = MIGRATION_AT
		expect(sidebarBadge(merge_pull_request, MIGRATION_NOW)).toMatchObject({ label: "Your turn" })
		expect(sidebarBadge(finished, MIGRATION_NOW)).toMatchObject({ label: "Done" })
		expect(sidebarBadge(finished, Num.sum(MIGRATION_NOW, MIGRATION_SIDEBAR_AFTER_MS))).toBeNull()
		// The removal is an offer that may never be taken.
		const { offer_removal } = MIGRATION_AT
		expect(sidebarBadge(offer_removal, MIGRATION_NOW)).toMatchObject({ label: "Done" })
		expect(sidebarBadge(offer_removal, Num.sum(MIGRATION_NOW, MIGRATION_SIDEBAR_AFTER_MS))).toBeNull()
		expect(sidebarBadge(stopped, MIGRATION_NOW)).toBeNull()
		expect(sidebarBadge(null, MIGRATION_NOW)).toBeNull()
	})
})

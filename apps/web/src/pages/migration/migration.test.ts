import { MIGRATION_NEXT_STEP_CODES } from "@maple/domain/migration/next-step"
import { MIGRATION_SIDEBAR_AFTER_MS } from "@maple/domain/migration/model"
import { isoTimestamp } from "@maple/domain/http/v2"
import { MigrationId } from "@maple/primitives"
import { Array as Arr, DateTime, Duration, Number as Num, Option } from "effect"
import { describe, expect, it } from "vitest"
import {
	importedFigures,
	importedPart,
	importedShare,
	importProgress,
	openPrompt,
	pollEvery,
	sidebarBadge,
	stepPosition,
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
	pullRequestLabel,
	pullRequestNumber,
	shownPeriod,
	totalUsageLabel,
	usageLabel,
} from "./format"
import { migrationPrompt, promptSentence } from "./prompt"
import { differenceLabel } from "./view-comparison"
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
			const { main, rows } = textAt(code)
			return (turn === "person" || turn === "problem") && main === null && rows.length === 0
		})
		expect(stuck).toEqual([])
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

	it("asks for the card and the merge in one step when the history needs a card", () => {
		const plan = MIGRATION_AT.merge_pull_request
		expect(nowText("merge_pull_request", plan, CLOCK).rows).toEqual([])
		expect(
			Arr.map(
				nowText("merge_pull_request", { ...plan, needs_card: true }, CLOCK).rows,
				(row) => row.title,
			),
		).toEqual(["Add a card", "Merge pull request #2184"])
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
		expect(title).toBe("Merge 2 pull requests to start")
		expect(main).toBeNull()
		expect(Arr.map(rows, (row) => row.title)).toEqual(["acme/shop#2184", "git.example.com/web/changes/7"])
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
		expect(nowText("finished", { ...finished, pull_requests }, CLOCK).detail).toContain("next to Maple")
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
		expect(Arr.map([0, 0.4, 103.4], totalUsageLabel)).toEqual(["$0", "Under $1", "About $103"])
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
		expect(
			Arr.map(
				[
					"https://github.com/acme/shop/pull/2184",
					"https://gitlab.com/acme/web/shop/-/merge_requests/12",
					"https://git.example.com/acme/shop/pull/7",
				],
				pullRequestLabel,
			),
		).toEqual(["acme/shop#2184", "acme/web/shop#12", "git.example.com/acme/shop/pull/7"])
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

	it("counts as imported what is in Maple, not what was left out or refused", () => {
		const row = {
			...logsOf(MIGRATION_AT.start_check),
			records: 100,
			bytes: 1000,
			usage_usd: 10,
			imported_records: 60,
			cut_records: 30,
			refused_records: 10,
		}
		expect(importedFigures(row)).toEqual({ records: 60, bytes: 600, usageUsd: 6 })
		expect(importedShare(row)).toBe(1)
		// Not counted yet: 5 of 10 days are sent, and 60 of their 100 records are in Maple.
		const uncounted = { ...row, records: null, uploaded_records: 100, days: 10, uploaded_days: 5 }
		expect(importedPart(uncounted)).toBeCloseTo(0.3)
	})

	it("keeps the usage of what was imported when the history is lowered to nothing", () => {
		const migration = MIGRATION_AT.importing
		const lowered = {
			...migration,
			history: Arr.map(migration.history, (row) => ({ ...row, days: 0, selected_days: 0 as const })),
		}
		expect(usageOf(migration).soFar).toBeGreaterThan(0)
		expect(usageOf(lowered).soFar).toBe(usageOf(migration).soFar)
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
		expect(states).toEqual(["done", "done", "done", "blocked", "next", "next"])
		expect(stepPosition("import")).toBe("Step 4 of 6: Import history")
	})

	it("keeps a finished migration in the sidebar for a week", () => {
		const { finished, merge_pull_request, stopped } = MIGRATION_AT
		expect(sidebarBadge(merge_pull_request, MIGRATION_NOW)).toMatchObject({ label: "Your turn" })
		expect(sidebarBadge(finished, MIGRATION_NOW)).toMatchObject({ label: "Done" })
		expect(sidebarBadge(finished, Num.sum(MIGRATION_NOW, MIGRATION_SIDEBAR_AFTER_MS))).toBeNull()
		expect(sidebarBadge(stopped, MIGRATION_NOW)).toBeNull()
		expect(sidebarBadge(null, MIGRATION_NOW)).toBeNull()
	})
})

import { describe, expect, it } from "@effect/vitest"
import { NOT_LIVE_YET } from "@maple/domain/migration/model"
import { DEFAULT_RETENTION_DAYS } from "@maple/domain/retention"
import { Array as Arr } from "effect"
import { type ImportFacts, planImport } from "./import-plan"

const NOW = Date.UTC(2026, 11, 10, 12)
const HOUR = 3_600_000
const live = (at: number) => ({ traces: at, logs: at, metrics: null })
const signalOf = (signal: "logs" | "traces" | "issues", days: number | null = 90) => ({
	signal,
	days,
	records: null,
	bytes: null,
	unavailable: null,
})
const dayOf = (day: string, signal: "logs" | "traces" | "issues" = "logs") => ({
	tool: "sentry",
	signal,
	day,
})
const pending = (day: string, signal: "logs" | "traces" | "issues" = "logs") => ({
	...dayOf(day, signal),
	state: "stored" as const,
})

const started: ImportFacts["migration"] = {
	history: { logs: 7, traces: 0, metrics: 0, events: 0 },
	readFinishedAt: NOW,
	scope: "both",
	importApprovedAt: NOW,
}

/** One tool with three days of logs selected, one service live for an hour. */
const facts = (more: Partial<ImportFacts> = {}): ImportFacts => ({
	migration: started,
	tools: [{ tool: "sentry", state: "read", signals: [signalOf("logs", 3)] }],
	services: [
		{ service: "api", skipped: false, liveSince: live(NOW - HOUR) },
		{ service: "web", skipped: false, liveSince: NOT_LIVE_YET },
	],
	completeDays: [],
	pending: [],
	retention: DEFAULT_RETENTION_DAYS,
	now: NOW,
	...more,
})
const settled = { services: [{ service: "api", skipped: false, liveSince: live(NOW - HOUR) }] }
const RANGE = ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10"]

describe("planImport", () => {
	it("takes nothing before a person started the import, unless there is nothing to start", () => {
		const waiting = {
			...settled,
			migration: { ...started, importApprovedAt: null },
			completeDays: [dayOf("2026-12-09")],
			pending: [pending("2026-12-09")],
		}
		expect(planImport(facts(waiting))).toEqual({ importable: [], unwanted: [], isComplete: false })
		const nothing = { ...waiting, tools: [{ tool: "sentry", state: "read" as const, signals: [] }] }
		expect(planImport(facts(nothing))).toEqual({
			importable: [],
			unwanted: [dayOf("2026-12-09")],
			isComplete: true,
		})
	})

	it("drops what was sent for a tool left out, or before only live data was to move", () => {
		const migration = { ...started, importApprovedAt: null }
		const twice = [pending("2026-12-09"), pending("2026-12-09")]
		const other = { ...pending("2026-12-08"), tool: "posthog" }
		const tools = [
			{ tool: "sentry", state: "skipped" as const, signals: [signalOf("logs")] },
			{ tool: "posthog", state: "read" as const, signals: [signalOf("logs")] },
		]
		const skipped = planImport(facts({ migration, tools, pending: [...twice, other] }))
		expect(skipped).toEqual({ importable: [], unwanted: [dayOf("2026-12-09")], isComplete: false })
		const live = planImport(facts({ migration: { ...migration, scope: "live" }, pending: twice }))
		expect(live.unwanted).toEqual([dayOf("2026-12-09")])
	})

	it("ends a history without live data at the last full day before its start", () => {
		const days = ["2026-12-07", "2026-12-08", "2026-12-09"]
		const plan = planImport(
			facts({
				migration: { ...started, scope: "history" },
				services: [],
				completeDays: Arr.map([...days, "2026-12-06"], (day) => dayOf(day)),
				pending: Arr.map([...days, "2026-12-10"], (day) => pending(day)),
			}),
		)
		expect(Arr.map(plan.importable, ({ day }) => day)).toEqual(["2026-12-09", "2026-12-08", "2026-12-07"])
		expect(Arr.map(plan.unwanted, ({ day }) => day)).toEqual(["2026-12-10"])
	})

	it("takes nothing before the first service is live", () => {
		const plan = planImport(
			facts({
				services: [{ service: "api", skipped: false, liveSince: NOT_LIVE_YET }],
				completeDays: [dayOf("2026-12-09")],
				pending: [pending("2026-12-09")],
			}),
		)
		expect(plan).toEqual({ importable: [], unwanted: [], isComplete: false })
	})

	it("takes complete days, the newest first, and issues last, as they were sent last", () => {
		const days = [
			dayOf("2026-12-10", "issues"),
			dayOf("2026-12-09", "issues"),
			dayOf("2026-12-07"),
			dayOf("2026-12-09"),
			dayOf("2026-12-08"),
		]
		const plan = planImport(
			facts({
				completeDays: Arr.filter(days, ({ day }) => day !== "2026-12-08"),
				pending: Arr.map(days, (day) => ({ ...day, state: "stored" as const })),
			}),
		)
		expect(plan.importable).toEqual([
			dayOf("2026-12-09"),
			dayOf("2026-12-07"),
			dayOf("2026-12-10", "issues"),
		])
		expect(plan.unwanted).toEqual([dayOf("2026-12-09", "issues")])
		expect(plan.isComplete).toBe(false)
	})

	it("finishes the day it began before a newer one", () => {
		const plan = planImport(
			facts({
				completeDays: [dayOf("2026-12-07"), dayOf("2026-12-09")],
				pending: [
					pending("2026-12-09"),
					pending("2026-12-07"),
					{ ...dayOf("2026-12-07"), state: "importing" },
				],
			}),
		)
		expect(plan.importable).toEqual([dayOf("2026-12-07"), dayOf("2026-12-09")])
	})

	it("waits with the day of the switch until every service is live or had its time", () => {
		const switchDay = {
			completeDays: [dayOf("2026-12-10")],
			pending: [pending("2026-12-10")],
		}
		expect(planImport(facts(switchDay)).importable).toEqual([])
		expect(planImport(facts({ ...switchDay, ...settled })).importable).toEqual([dayOf("2026-12-10")])
		const later = planImport(facts({ ...switchDay, now: NOW + 2 * HOUR }))
		expect(later.importable).toEqual([dayOf("2026-12-10")])
	})

	it("lets go of a skipped tool and of days outside the range", () => {
		const early = { completeDays: [dayOf("2026-11-01")], pending: [pending("2026-11-01")] }
		expect(planImport(facts(early)).unwanted).toEqual([dayOf("2026-11-01")])
		// The end still moves while a service may go live.
		const late = { completeDays: [dayOf("2026-12-11")], pending: [pending("2026-12-11")] }
		expect(planImport(facts(late)).unwanted).toEqual([])
		expect(planImport(facts({ ...late, ...settled })).unwanted).toEqual([dayOf("2026-12-11")])
		const skipped = planImport(
			facts({
				tools: [{ tool: "sentry", state: "skipped", signals: [signalOf("logs")] }],
				completeDays: [dayOf("2026-12-09")],
				pending: [pending("2026-12-09")],
			}),
		)
		expect(skipped.unwanted).toEqual([dayOf("2026-12-09")])
	})

	it("lets go of days Maple would delete right away", () => {
		const day = { completeDays: [dayOf("2026-12-07")], pending: [pending("2026-12-07")] }
		expect(planImport(facts(day)).importable).toEqual([dayOf("2026-12-07")])
		const short = { ...day, retention: { ...DEFAULT_RETENTION_DAYS, logs: 1 } }
		expect(planImport(facts(short)).unwanted).toEqual([dayOf("2026-12-07")])
	})

	it("lets go of issues of an upload that broke off", () => {
		const today = dayOf("2026-12-10", "issues")
		const broken = dayOf("2026-12-09", "issues")
		const plan = planImport(
			facts({
				completeDays: [today],
				pending: [pending(today.day, "issues"), pending(broken.day, "issues")],
			}),
		)
		expect(plan).toMatchObject({ importable: [today], unwanted: [broken] })
		// Without a later one it has a day to go on.
		expect(planImport(facts({ pending: [pending(broken.day, "issues")] })).unwanted).toEqual([])
		const old = dayOf("2026-12-08", "issues")
		expect(planImport(facts({ pending: [pending(old.day, "issues")] })).unwanted).toEqual([old])
	})

	it("is complete once every day of the settled range is here and imported", () => {
		const all = { ...settled, completeDays: Arr.map(RANGE, (day) => dayOf(day)) }
		expect(planImport(facts(all)).isComplete).toBe(true)
		expect(planImport(facts({ ...all, completeDays: Arr.drop(all.completeDays, 1) })).isComplete).toBe(
			false,
		)
		expect(planImport(facts({ ...all, pending: [pending("2026-12-07")] })).isComplete).toBe(false)
		expect(planImport(facts({ ...all, services: facts().services })).isComplete).toBe(false)
		expect(
			planImport(facts({ ...all, migration: { ...facts().migration, readFinishedAt: null } }))
				.isComplete,
		).toBe(false)
		const reading = { tool: "datadog", state: "reading" as const, signals: [] }
		expect(planImport(facts({ ...all, tools: [...facts().tools, reading] })).isComplete).toBe(false)
	})

	it("is complete without history when none is selected or the tool has none", () => {
		const none = planImport(
			facts({
				tools: [
					{
						tool: "sentry",
						state: "read",
						signals: [signalOf("traces"), signalOf("issues", 0)],
					},
				],
				completeDays: [dayOf("2026-12-10", "issues")],
			}),
		)
		expect(none.isComplete).toBe(true)
	})

	it("is not complete before the issues were sent once", () => {
		const onlyIssues = (signal: ReturnType<typeof signalOf> | null) =>
			planImport(
				facts({
					tools: [{ tool: "sentry", state: "read", signals: signal === null ? [] : [signal] }],
				}),
			).isComplete
		expect(onlyIssues(signalOf("issues", null))).toBe(false)
		expect(onlyIssues(null)).toBe(true)
	})
})

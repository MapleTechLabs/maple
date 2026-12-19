/**
 * The configuration writes added for ingest sources, alert destinations, maintenance windows and
 * dashboards, run through the registry against the real services and a migrated database. Each
 * test reads the change back through the list tool an agent would use next.
 */
import * as DateTime from "effect/DateTime"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import * as Policy from "@maple/domain/policy"
import { installFakeWarehouse, restoreWarehouse } from "../../__evals__/fake-warehouse"
import {
	asCaller,
	makeEvalRuntime,
	markdown,
	runToolDirect,
	type EvalRuntime,
} from "../../__evals__/eval-runtime"
import { ADMIN_CALLER, CONFIG_WORLD, seedConfigWorld } from "../../../evals/config/world"

const W = CONFIG_WORLD

let admin: EvalRuntime
let member: EvalRuntime
/** What the next webhook delivery answers with; the destinations' URLs are never really called. */
let webhookStatus = 200
const delivered: Array<string> = []

interface ToolResult {
	readonly isError?: boolean
	readonly structuredContent?: unknown
	readonly content?: ReadonlyArray<{ readonly text?: string }>
}

beforeAll(async () => {
	vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
		delivered.push(String(input instanceof Request ? input.url : input))
		return new Response(webhookStatus === 200 ? "ok" : "upstream said no", { status: webhookStatus })
	})
	installFakeWarehouse([], undefined, "empty")
	member = makeEvalRuntime()
	await seedConfigWorld(member)
	admin = asCaller(member, ADMIN_CALLER)
})

afterAll(async () => {
	restoreWarehouse()
	vi.unstubAllGlobals()
	await member.dispose()
})

const run = (name: string, params: unknown, rt: EvalRuntime = admin): Promise<ToolResult> =>
	runToolDirect(rt, name, params)

const text = async (name: string, params: unknown = {}, rt: EvalRuntime = admin) =>
	markdown(await run(name, params, rt))

/** The row of a markdown table whose cells include `label`, or undefined. */
const rowOf = (table: string, label: string) =>
	table.split("\n").find((line) => line.startsWith("|") && line.includes(label))

/** A listed resource's id, read from the first id-shaped cell of its row. */
const idOf = (table: string, label: string, pattern: RegExp) => rowOf(table, label)?.match(pattern)?.[0]

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/

describe("manage_ingest_source", () => {
	it("pauses until a time, and refuses one that has already passed", async () => {
		const until = DateTime.formatIso(
			DateTime.makeUnsafe(DateTime.nowUnsafe().epochMilliseconds + 24 * 3_600_000),
		)
		const paused = await text("manage_ingest_source", {
			action: "pause",
			source: W.source,
			resume_at: until,
		})
		expect(paused).toContain(until.slice(0, 16))

		const past = await run("manage_ingest_source", {
			action: "pause",
			source: W.source,
			resume_at: "2020-01-01T00:00:00Z",
		})
		expect(past.isError).toBe(true)
		expect(markdown(past)).toContain("future")
		await run("manage_ingest_source", { action: "resume", source: W.source })
	})

	it("limits the signals a token may send, and lifts the limit", async () => {
		const limited = await text("manage_ingest_source", {
			action: "update",
			source: W.source,
			allowed_signals: ["traces", "logs"],
		})
		expect(limited).toMatch(/Signals.*traces, logs/)

		const lifted = await text("manage_ingest_source", {
			action: "update",
			source: W.source,
			allow_all_signals: true,
		})
		expect(lifted).toMatch(/Signals.*all/)
	})

	it("deletes a token source only when confirmed", async () => {
		const unconfirmed = await run("manage_ingest_source", {
			action: "delete",
			source: W.pausedSource,
			confirm: false,
		})
		expect(unconfirmed.isError).toBe(true)
		expect(await text("list_ingest_sources")).toContain(W.pausedSource)

		const deleted = await text("manage_ingest_source", {
			action: "delete",
			source: W.pausedSource,
			confirm: true,
		})
		expect(deleted).toContain("Ingest source deleted")
		expect(await text("list_ingest_sources")).not.toContain(W.pausedSource)
	})

	it("refuses a member, who may not manage sources", async () => {
		const refused = await run("manage_ingest_source", { action: "pause", source: W.source }, member)
		expect(refused.isError).toBe(true)
		const row = rowOf(await text("list_ingest_sources"), W.source)
		expect(row).not.toContain("paused")
	})
})

describe("manage_alert_destination", () => {
	it("turns a destination off and on again without touching its target", async () => {
		const off = await text("manage_alert_destination", {
			action: "update",
			destination: W.unusedDestination,
			enabled: false,
		})
		expect(off).toContain("Alert destination updated")
		expect(off).toContain("hooks.example.com")
		expect(await text("list_alert_destinations", { enabled_only: true })).not.toContain(
			W.unusedDestination,
		)

		await run("manage_alert_destination", {
			action: "update",
			destination: W.unusedDestination,
			enabled: true,
		})
		expect(await text("list_alert_destinations", { enabled_only: true })).toContain(W.unusedDestination)
	})

	it("reports a delivered test, and a refused one as the result with its reason", async () => {
		delivered.length = 0
		webhookStatus = 200
		const sent = await run("manage_alert_destination", { action: "test", destination: W.destination })
		expect(sent.isError).not.toBe(true)
		expect(markdown(sent)).toContain("Destination test passed")
		// The transport's own words say a message went out; the headline never claims it.
		expect(markdown(sent)).toContain("Test notification sent")
		expect(delivered).toEqual(["https://hooks.example.com/maple/ops"])

		webhookStatus = 500
		const failed = await run("manage_alert_destination", { action: "test", destination: W.destination })
		expect(failed.isError).not.toBe(true)
		expect(markdown(failed)).toContain("Destination test failed")
		// The failure is recorded on the destination, where the next list shows it.
		expect(rowOf(await text("list_alert_destinations"), W.destination)).not.toMatch(/\| - \|$/)
		webhookStatus = 200
	})

	it("offers only the destination type that needs no credential", async () => {
		const refused = await run("manage_alert_destination", {
			action: "create",
			name: "Pager",
			type: "pagerduty",
		})
		expect(refused.isError).toBe(true)
		expect(await text("list_alert_destinations")).not.toContain("Pager")
	})

	it("tells a member they may not delete before asking them to confirm", async () => {
		const refused = await run(
			"manage_alert_destination",
			{ action: "delete", destination: W.destination, confirm: false },
			member,
		)
		expect(refused.isError).toBe(true)
		expect(markdown(refused)).not.toContain("not confirmed")
		expect(markdown(refused)).toContain(Policy.denialFor("alerts:manage").message)
	})

	it("refuses a member, who may not manage alerts", async () => {
		const refused = await run(
			"manage_alert_destination",
			{ action: "update", destination: W.destination, enabled: false },
			member,
		)
		expect(refused.isError).toBe(true)
		expect(await text("list_alert_destinations", { enabled_only: true })).toContain(W.destination)
	})
})

describe("manage_maintenance_window action=update", () => {
	const windowId = async () => {
		const id = idOf(await text("list_maintenance_windows"), W.window, UUID)
		if (id === undefined) throw new Error("the seeded maintenance window is not listed")
		return id
	}

	it("refuses to remove the last matcher, or to turn a weekly window into a one-off", async () => {
		const id = await windowId()
		const noMatcher = await run("manage_maintenance_window", {
			action: "update",
			maintenance_window_id: id,
			services: [],
		})
		expect(noMatcher.isError).toBe(true)
		expect(markdown(noMatcher)).toContain("at least one matcher")

		const oneOff = await run("manage_maintenance_window", {
			action: "update",
			maintenance_window_id: id,
			ends_at: DateTime.formatIso(
				DateTime.makeUnsafe(DateTime.nowUnsafe().epochMilliseconds + 3_600_000),
			),
		})
		expect(oneOff.isError).toBe(true)
		expect(markdown(oneOff)).toContain("repeats weekly")
		expect(rowOf(await text("list_maintenance_windows"), W.window)).toContain("services: checkout")
	})

	it("moves a one-off window's start and keeps its length", async () => {
		// Window bounds are kept to the second.
		const start = Math.floor(DateTime.nowUnsafe().epochMilliseconds / 1000) * 1000 + 24 * 3_600_000
		const created = await run("manage_maintenance_window", {
			action: "create",
			name: "Database migration",
			schedule_type: "once",
			starts_at: DateTime.formatIso(DateTime.makeUnsafe(start)),
			duration_minutes: 90,
			services: ["checkout"],
		})
		const id = markdown(created).match(UUID)?.[0]
		expect(id).toBeDefined()

		const later = start + 2 * 3_600_000
		const moved = await text("manage_maintenance_window", {
			action: "update",
			maintenance_window_id: id,
			starts_at: DateTime.formatIso(DateTime.makeUnsafe(later)),
		})
		expect(moved).toContain(
			`once ${DateTime.formatIso(DateTime.makeUnsafe(later))} to ${DateTime.formatIso(DateTime.makeUnsafe(later + 90 * 60_000))}`,
		)
	})
})

import { afterAll, beforeAll, describe, expect, it } from "vitest"
import * as Policy from "@maple/domain/policy"
import { DateTime, Effect, Schema, Array as Arr } from "effect"
import {
	DeleteUptimeMonitorOutput,
	ListUptimeMonitorsOutput,
	UptimeMonitorMutationOutput,
} from "@maple/domain/mcp-outputs"
import { UptimeMonitorLimitReachedError } from "@maple/domain/http"
import { UptimeMonitorConfig } from "@maple/domain/uptime"
import { RoleName } from "@maple/primitives"
import { executeSql } from "@maple/backend-testing/test-pglite"
import type { McpToolResult } from "../types"
import { makeEvalRuntime, markdown, runToolDirect, type EvalRuntime } from "../../__evals__/eval-runtime"
import {
	buildUptimeConfig,
	targetSummary,
	toMcpUptimeError,
	updateUptimeConfig,
} from "../../lib/uptime-monitors"

let member: EvalRuntime
let admin: EvalRuntime
beforeAll(() => {
	member = makeEvalRuntime()
	admin = {
		...member,
		tenant: {
			...member.tenant,
			roles: [Schema.decodeSync(RoleName)("org:admin")],
			permissions: Policy.grantsOf(["org:admin"]),
		},
	}
})
afterAll(async () => {
	await member.dispose()
})

const decode = <S extends Schema.Codec<unknown, unknown>>(schema: S, result: McpToolResult) =>
	Schema.decodeSync(schema)(result.structuredContent)

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"

it("create_uptime_monitor enforces permissions and returns defaults for HTTP and heartbeat checks", async () => {
	{
		// is refused for a member who is not an org admin
		const result = await runToolDirect(member, "create_uptime_monitor", {
			name: "member-api",
			kind: "http",
			url: "https://api.acme.dev/health",
		})
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain(Policy.denialFor("uptime_monitors:manage").message)
	}
	{
		// creates an http check expecting 2xx and points at the monitor list
		const result = await runToolDirect(admin, "create_uptime_monitor", {
			name: "checkout-api",
			kind: "http",
			url: "https://api.acme.dev/health",
			service: "checkout",
		})
		const output = decode(UptimeMonitorMutationOutput, result)
		expect(output.monitor).toMatchObject({
			kind: "http",
			target: "GET https://api.acme.dev/health",
			status: "pending",
			serviceName: "checkout",
			intervalSeconds: 60,
			failuresToDown: 2,
		})
		expect(output.pingCommand).toBeNull()
		expect(markdown(result)).toContain("list_uptime_monitors")
	}
	{
		// returns a heartbeat's ping URL and curl line as data, never in the rendered text
		const result = await runToolDirect(admin, "create_uptime_monitor", {
			name: "nightly-backup",
			kind: "heartbeat",
			heartbeat_interval_seconds: 86400,
		})
		const output = decode(UptimeMonitorMutationOutput, result)
		expect(output.monitor.heartbeatUrl).toMatch(/\/hb\/[\w-]+$/u)
		expect(output.pingCommand).toBe(`curl -fsS -m 10 --retry 3 ${output.monitor.heartbeatUrl}`)
		expect(output.monitor.target).toBe("ping every 24h, 5m grace")
		// Rendered text may be relayed to chat channels: the credential stays out of it.
		expect(markdown(result)).not.toContain("/hb/")
		expect(markdown(result)).toContain("structured output")
		expect(markdown(result)).toContain("none (incidents still open in the inbox)")
	}
})

it("create_uptime_monitor rejects incompatible settings and out-of-range intervals", async () => {
	{
		// refuses a time zone with an interval heartbeat instead of dropping it
		const created = await runToolDirect(admin, "create_uptime_monitor", {
			name: "hb-zone",
			kind: "heartbeat",
			heartbeat_interval_seconds: 3600,
			time_zone: "Europe/Berlin",
		})
		expect(created.isError).toBe(true)
		expect(markdown(created)).toContain("time_zone applies to a cron schedule")

		await runToolDirect(admin, "create_uptime_monitor", {
			name: "hb-zone-update",
			kind: "heartbeat",
			heartbeat_interval_seconds: 3600,
		})
		const updated = await runToolDirect(admin, "update_uptime_monitor", {
			monitor: "hb-zone-update",
			heartbeat_interval_seconds: 7200,
			// The retired spelling is still read, as the same parameter.
			timezone: "Europe/Berlin",
		})
		expect(updated.isError).toBe(true)
		expect(markdown(updated)).toContain("time_zone applies to a cron schedule")
	}
	{
		// refuses probe-only settings for a heartbeat, naming the field
		const interval = await runToolDirect(admin, "create_uptime_monitor", {
			name: "hb-interval",
			kind: "heartbeat",
			heartbeat_interval_seconds: 3600,
			interval_seconds: 60,
		})
		expect(interval.isError).toBe(true)
		expect(markdown(interval)).toContain("interval_seconds applies to http, tcp and dns monitors")
		const failures = await runToolDirect(admin, "create_uptime_monitor", {
			name: "hb-failures",
			kind: "heartbeat",
			heartbeat_interval_seconds: 3600,
			failures_to_down: 3,
		})
		expect(failures.isError).toBe(true)
		expect(markdown(failures)).toContain("failures_to_down applies to http, tcp and dns monitors")

		await runToolDirect(admin, "create_uptime_monitor", {
			name: "hb-update",
			kind: "heartbeat",
			heartbeat_interval_seconds: 3600,
		})
		const update = await runToolDirect(admin, "update_uptime_monitor", {
			monitor: "hb-update",
			interval_seconds: 120,
		})
		expect(update.isError).toBe(true)
		expect(markdown(update)).toContain("interval_seconds applies to http, tcp and dns monitors")
	}
	{
		// names a field that belongs to another kind instead of dropping it
		const result = await runToolDirect(admin, "create_uptime_monitor", {
			name: "wrong-field",
			kind: "http",
			url: "https://api.acme.dev/health",
			port: 443,
		})
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain("port applies to tcp monitors")
	}
	{
		// refuses an interval outside 30 to 3600 seconds
		const result = await runToolDirect(admin, "create_uptime_monitor", {
			name: "too-fast",
			kind: "tcp",
			host: "db.acme.dev",
			port: 5432,
			interval_seconds: 5,
		})
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain("30 to 3600")
	}
})

it("list_uptime_monitors sorts failing monitors first and filters by service", async () => {
	{
		// puts a down monitor first with its error, uptime share and failing trace
		const created = decode(
			UptimeMonitorMutationOutput,
			await runToolDirect(admin, "create_uptime_monitor", {
				name: "payments-db",
				kind: "tcp",
				host: "db.acme.dev",
				port: 5432,
			}),
		)
		const at = DateTime.nowUnsafe().epochMilliseconds - 60_000
		await executeSql(
			member.testDb,
			`UPDATE uptime_monitor_states SET status = 'down', consecutive_failures = 2,
			 last_check_json = $2, recent_json = $3 WHERE monitor_id = $1`,
			[
				created.monitor.id,
				JSON.stringify({
					at,
					ok: false,
					durationMs: 10000,
					statusCode: null,
					error: "Connection timed out",
					traceId: TRACE_ID,
				}),
				JSON.stringify([
					{ at: at - 120_000, ok: true, durationMs: 12 },
					{ at: at - 60_000, ok: false, durationMs: 10000 },
					{ at: at - 30_000, ok: true, durationMs: 15 },
					{ at, ok: false, durationMs: 10000 },
				]),
			],
		)

		const result = await runToolDirect(member, "list_uptime_monitors", {})
		const output = decode(ListUptimeMonitorsOutput, result)
		expect(output.monitors[0]).toMatchObject({
			name: "payments-db",
			status: "down",
			uptimeRatio: 0.5,
			lastCheck: { error: "Connection timed out", traceId: TRACE_ID },
		})
		expect(output.counts.down).toBe(1)
		expect(markdown(result)).toContain(`inspect_trace trace_id="${TRACE_ID}"`)

		const down = decode(
			ListUptimeMonitorsOutput,
			await runToolDirect(member, "list_uptime_monitors", { status: "down" }),
		)
		expect(Arr.map(down.monitors, (monitor) => monitor.name)).toEqual(["payments-db"])
	}

	{
		// filters by service and scopes status counts to that service
		const output = decode(
			ListUptimeMonitorsOutput,
			await runToolDirect(member, "list_uptime_monitors", { service: "checkout" }),
		)
		expect(Arr.map(output.monitors, (monitor) => monitor.name)).toEqual(["checkout-api"])
		expect(output.counts).toEqual({ up: 0, down: 0, pending: 1, paused: 0 })
	}
})

it("list_uptime_monitors shows the ping URL only to admins with write access", async () => {
	const created = decode(
		UptimeMonitorMutationOutput,
		await runToolDirect(admin, "create_uptime_monitor", {
			name: "weekly-report",
			kind: "heartbeat",
			heartbeat_interval_seconds: 604800,
		}),
	)
	const pingUrl = created.monitor.heartbeatUrl
	expect(pingUrl).toMatch(/\/hb\/[\w-]+$/u)

	const memberResult = await runToolDirect(member, "list_uptime_monitors", {})
	const memberRow = decode(ListUptimeMonitorsOutput, memberResult).monitors.find(
		(row) => row.id === created.monitor.id,
	)
	expect(memberRow?.heartbeatUrl).toBeNull()
	expect(JSON.stringify(memberResult)).not.toContain("/hb/")

	const adminRow = decode(
		ListUptimeMonitorsOutput,
		await runToolDirect(admin, "list_uptime_monitors", {}),
	).monitors.find((row) => row.id === created.monitor.id)
	expect(adminRow?.heartbeatUrl).toBe(pingUrl)

	// An admin's credential that cannot write monitors does not get the ping URL either.
	const readOnlyKey: EvalRuntime = { ...admin, tenant: { ...admin.tenant, readOnly: true } }
	const withoutWriteScope: EvalRuntime = {
		...admin,
		tenant: { ...admin.tenant, scopes: ["uptime_monitors:read", "alerts:write"] },
	}
	const withWriteScope: EvalRuntime = {
		...admin,
		tenant: { ...admin.tenant, scopes: ["uptime_monitors:write"] },
	}
	const urlSeenBy = async (runtime: EvalRuntime) => {
		const result = await runToolDirect(runtime, "list_uptime_monitors", {})
		const row = decode(ListUptimeMonitorsOutput, result).monitors.find(
			(each) => each.id === created.monitor.id,
		)
		return { url: row?.heartbeatUrl, anywhere: JSON.stringify(result).includes("/hb/") }
	}
	expect(await urlSeenBy(readOnlyKey)).toEqual({ url: null, anywhere: false })
	expect(await urlSeenBy(withoutWriteScope)).toEqual({ url: null, anywhere: false })
	expect(await urlSeenBy(withWriteScope)).toEqual({ url: pingUrl, anywhere: true })
})

it("update_uptime_monitor changes state and service links by monitor name", async () => {
	// pauses a monitor by name, then resumes it from pending
	const paused = decode(
		UptimeMonitorMutationOutput,
		await runToolDirect(admin, "update_uptime_monitor", { monitor: "checkout-api", enabled: false }),
	)
	expect(paused.monitor).toMatchObject({ enabled: false, status: "paused" })

	const resumed = await runToolDirect(admin, "update_uptime_monitor", {
		monitor: "checkout-api",
		enabled: true,
		interval_seconds: 300,
	})
	expect(decode(UptimeMonitorMutationOutput, resumed).monitor).toMatchObject({
		enabled: true,
		status: "pending",
		intervalSeconds: 300,
	})

	// unlinks a monitor's service with clear_service, and refuses it together with service
	await runToolDirect(admin, "create_uptime_monitor", {
		name: "linked-api",
		kind: "http",
		url: "https://api.acme.dev/linked",
		service: "billing",
	})
	const both = await runToolDirect(admin, "update_uptime_monitor", {
		monitor: "linked-api",
		service: "payments",
		clear_service: true,
	})
	expect(both.isError).toBe(true)
	expect(markdown(both)).toContain("not both")

	const cleared = decode(
		UptimeMonitorMutationOutput,
		await runToolDirect(admin, "update_uptime_monitor", {
			monitor: "linked-api",
			clear_service: true,
		}),
	)
	expect(cleared.monitor.serviceName).toBeNull()

	// says which monitors exist when the name matches none
	const result = await runToolDirect(admin, "update_uptime_monitor", {
		monitor: "nope",
		enabled: false,
	})
	expect(result.isError).toBe(true)
	expect(markdown(result)).toContain("list_uptime_monitors")
})

it("delete_uptime_monitor checks access before confirmation and removes a confirmed monitor", async () => {
	{
		// refuses a member outright, without asking them to confirm first
		const result = await runToolDirect(member, "delete_uptime_monitor", {
			monitor: "nightly-backup",
			confirm: false,
		})
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain(Policy.denialFor("uptime_monitors:manage").message)
		expect(markdown(result)).not.toContain("confirm=true")
	}
	{
		// asks for confirmation before deleting
		const result = await runToolDirect(admin, "delete_uptime_monitor", {
			monitor: "nightly-backup",
			confirm: false,
		})
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain("confirm=true")
	}
	{
		// deletes a confirmed monitor so it no longer lists
		const result = await runToolDirect(admin, "delete_uptime_monitor", {
			monitor: "nightly-backup",
			confirm: true,
		})
		expect(decode(DeleteUptimeMonitorOutput, result)).toMatchObject({
			deleted: true,
			name: "nightly-backup",
		})
		const listed = decode(
			ListUptimeMonitorsOutput,
			await runToolDirect(member, "list_uptime_monitors", {}),
		)
		expect(Arr.map(listed.monitors, (monitor) => monitor.name)).not.toContain("nightly-backup")
	}
})

it("explains how many included monitors the organization has used", () => {
	const error = toMcpUptimeError("create_uptime_monitor")(
		new UptimeMonitorLimitReachedError({ message: "limit", limit: 10 }),
	)
	expect.soft(error._tag).toBe("@maple/mcp/errors/McpUnavailableError")
	expect.soft(error.message).toContain("This organization has used its 10 included uptime monitors")
})

it("replaces HTTP status rules and protects headers across origins", async () => {
	{
		// swaps the expected status of an http check and keeps its other assertions
		const current = await Effect.runPromise(
			buildUptimeConfig("http", {
				url: "https://api.acme.dev/health",
				max_response_ms: 800,
				body_contains: "ok",
			}),
		)
		const next = await Effect.runPromise(updateUptimeConfig(current, { expected_status: "204" }))
		expect(next).toMatchObject({
			assertions: [
				{ _tag: "status", op: "is", value: "204" },
				{ _tag: "latency", underMs: 800 },
				{ _tag: "body", op: "contains", value: "ok" },
			],
		})
	}
	{
		// never carries stored headers to a URL on another origin
		const current = {
			_tag: "http" as const,
			url: "https://api.acme.dev/health",
			method: "GET" as const,
			headers: { authorization: "Bearer secret" },
			timeoutMs: 10000,
			assertions: [{ _tag: "status" as const, op: "is" as const, value: "2xx" }],
		}
		const moved = await Effect.runPromise(
			Effect.flip(updateUptimeConfig(current, { url: "https://evil.example.net/health" })),
		)
		expect(moved.message).toContain("only move to another origin from the dashboard")
		const samePlace = await Effect.runPromise(
			updateUptimeConfig(current, { url: "https://api.acme.dev/ready" }),
		)
		expect(samePlace).toMatchObject({ url: "https://api.acme.dev/ready", headers: current.headers })
		const noHeaders = await Effect.runPromise(
			updateUptimeConfig({ ...current, headers: {} }, { url: "https://status.acme.io/health" }),
		)
		expect(noHeaders).toMatchObject({ url: "https://status.acme.io/health" })
	}
	{
		// replaces an is_not status rule instead of adding a second status rule beside it
		const current = {
			_tag: "http" as const,
			url: "https://api.acme.dev/health",
			method: "GET" as const,
			headers: {},
			timeoutMs: 10000,
			assertions: [
				{ _tag: "status" as const, op: "is_not" as const, value: "5xx" },
				{ _tag: "body" as const, op: "not_contains" as const, value: "error" },
			],
		}
		const next = await Effect.runPromise(updateUptimeConfig(current, { expected_status: "503" }))
		expect(next).toMatchObject({
			assertions: [
				{ _tag: "status", op: "is", value: "503" },
				{ _tag: "body", op: "not_contains", value: "error" },
			],
		})
	}
})

it("clears optional HTTP and DNS checks and rejects conflicting values", async () => {
	{
		// removes the body and response time checks when asked
		const current = await Effect.runPromise(
			buildUptimeConfig("http", {
				url: "https://api.acme.dev/health",
				max_response_ms: 800,
				body_contains: "ok",
			}),
		)
		const next = await Effect.runPromise(
			updateUptimeConfig(current, { clear_body_contains: true, clear_max_response_ms: true }),
		)
		expect(next).toMatchObject({ assertions: [{ _tag: "status", op: "is", value: "2xx" }] })
	}
	{
		// removes a dns expected answer when asked
		const current = await Effect.runPromise(
			buildUptimeConfig("dns", { host: "acme.dev", record_type: "A", expected: "93.184.216.34" }),
		)
		const next = await Effect.runPromise(updateUptimeConfig(current, { clear_expected: true }))
		expect(next).toMatchObject({ _tag: "dns", hostname: "acme.dev" })
		expect(next !== undefined && next._tag === "dns" ? next.expected : "unset").toBeUndefined()
	}
	{
		// refuses a clear flag together with the value it clears
		const current = await Effect.runPromise(
			buildUptimeConfig("http", { url: "https://api.acme.dev/health" }),
		)
		const exit = await Effect.runPromiseExit(
			updateUptimeConfig(current, { body_contains: "ok", clear_body_contains: true }),
		)
		expect(exit._tag).toBe("Failure")
	}
})

it("explains unsupported heartbeat schedules and multi-step configuration", async () => {
	{
		// refuses a heartbeat with both an interval and a cron schedule
		const exit = await Effect.runPromiseExit(
			buildUptimeConfig("heartbeat", { heartbeat_interval_seconds: 3600, cron: "0 * * * *" }),
		)
		expect(exit._tag).toBe("Failure")
	}
	{
		// points multi-step steps at the REST API before checking which fields fit the kind
		const multistep = Schema.decodeSync(UptimeMonitorConfig)({
			_tag: "multistep",
			timeoutMs: 30_000,
			steps: [
				{
					name: "Health",
					method: "GET",
					url: "https://api.acme.dev/health",
					headers: {},
					assertions: [],
					extract: [],
				},
			],
		})
		const messages = await Promise.all(
			Arr.map(
				[
					buildUptimeConfig("multistep", { url: "https://api.acme.dev/health" }),
					updateUptimeConfig(multistep, { url: "https://api.acme.dev/other" }),
				],
				(attempt) =>
					Effect.runPromise(
						Effect.match(attempt, {
							onFailure: (error) => error.message,
							onSuccess: () => "applied",
						}),
					),
			),
		)
		expect(Arr.every(messages, (message) => message.includes("/v2/uptime_monitors"))).toBe(true)
		expect(await Effect.runPromise(updateUptimeConfig(multistep, {}))).toBeUndefined()
	}
})

describe("targetSummary", () => {
	it("reads a zero grace as seconds, not hours", () => {
		expect(
			targetSummary({
				_tag: "heartbeat",
				schedule: { _tag: "interval", seconds: 3600 },
				graceSeconds: 0,
			}),
		).toBe("ping every 1h, 0s grace")
	})
})

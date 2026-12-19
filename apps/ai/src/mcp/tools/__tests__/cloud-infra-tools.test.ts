/** AWS resources, Google Cloud workloads and Supabase projects through list_infra and inspect_infra. */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Schema, Array as Arr, String as Str } from "effect"

import { InspectInfraOutput, ListInfraOutput } from "@maple/domain/mcp-outputs"
import type { McpToolResult } from "../types"

import { installFakeWarehouse, restoreWarehouse, type FixtureRule } from "../../__evals__/fake-warehouse"
import { makeEvalRuntime, markdown, runToolDirect, type EvalRuntime } from "../../__evals__/eval-runtime"
import {
	CLOUD_WORLD,
	awsCappedSqsRules,
	awsFixtureRules,
	gcpFixtureRules,
	supabaseCappedRules,
	supabaseFixtureRules,
} from "../../__evals__/cloud-world"

const WINDOW = { start_time: "2026-10-01 06:00:00", end_time: "2026-10-01 12:00:00" }
/** A window nothing else asks for, so an org without the integration is read fresh, not from cache. */
const QUIET_WINDOW = { start_time: "2026-09-01 06:00:00", end_time: "2026-09-01 12:00:00" }

/** Its own window, so the fleet at the read's limit is read fresh. */
const CAPPED_WINDOW = { start_time: "2026-08-01 06:00:00", end_time: "2026-08-01 12:00:00" }

const CONNECTED: ReadonlyArray<FixtureRule> = [
	...awsFixtureRules(),
	...gcpFixtureRules(),
	...supabaseFixtureRules(),
]
// The fake reads this array on every call: emptying it is an org with no cloud integration.
const rules: FixtureRule[] = [...CONNECTED]

let rt: EvalRuntime
beforeAll(() => {
	installFakeWarehouse(rules, undefined, "empty")
	rt = makeEvalRuntime()
})
afterAll(async () => {
	restoreWarehouse()
	await rt.dispose()
})

const call = (name: string, params: Record<string, unknown>): Promise<McpToolResult> =>
	runToolDirect(rt, name, { ...WINDOW, ...params })

const decode = <S extends Schema.Codec<unknown, unknown>>(schema: S, result: McpToolResult) =>
	Schema.decodeSync(schema)(result.structuredContent)

describe("list_infra cloud kinds", () => {
	it("reads status=hot as what the AWS page flags, counted against the whole fleet", async () => {
		const section = decode(
			ListInfraOutput,
			await call("list_infra", { kind: "aws_resources", status: "hot" }),
		).sections[0]
		expect(Arr.map(section?.rows ?? [], (row) => row.name)).toEqual([
			CLOUD_WORLD.failingFunction,
			CLOUD_WORLD.hotDatabase,
		])
		expect(section?.summary?.total).toBe(5)
	})

	it("refuses a filter a cloud kind's rows do not carry, instead of an empty list", async () => {
		const supabase = await call("list_infra", { kind: "supabase_projects", region: "us-east-1" })
		const aws = await call("list_infra", { kind: "aws_resources", namespace: "default" })
		expect([supabase.isError, aws.isError]).toEqual([true, true])
		expect(markdown(supabase)).toContain('kind="supabase_projects" takes search, status')
		expect(markdown(aws)).toContain("cannot be filtered by namespace")
		expect(markdown(aws)).toContain("takes cluster, resource_type, region, project, search, status")
	})

	it("lists Supabase projects by project ref, a logs-only one included", async () => {
		const result = await call("list_infra", { kind: "supabase_projects" })
		const rows = decode(ListInfraOutput, result).sections[0]?.rows ?? []
		expect(Arr.map(rows, (row) => row.name)).toEqual([
			CLOUD_WORLD.supabaseProject,
			CLOUD_WORLD.logsOnlyProject,
		])
		expect(rows[0]?.disk).toBeCloseTo(0.93, 3)
		expect(rows[0]?.errorRate).toBeCloseTo(0.005, 4)
		expect(rows[1]?.cpu).toBeUndefined()
		expect(rows[1]?.requests).toBe(900)
		expect(markdown(result)).toContain("AT LIMIT: storage 93.00% full")
	})

	it("reads a Supabase project's newest signal, an unsampled share as unknown, and a capped fleet", async () => {
		rules.length = 0
		rules.push(...supabaseCappedRules())
		const [listed, inspected] = await Promise.all([
			runToolDirect(rt, "list_infra", {
				...CAPPED_WINDOW,
				kind: "supabase_projects",
				search: "proj-0000",
			}),
			runToolDirect(rt, "inspect_infra", { ...CAPPED_WINDOW, kind: "supabase_project", name: "zz" }),
		])
		rules.length = 0
		rules.push(...CONNECTED)
		const section = decode(ListInfraOutput, listed).sections[0]
		const row = section?.rows[0]
		// Logs kept arriving an hour after the last metric.
		expect(row?.lastSeen).toContain("10:59")
		// A memory total with no usage sample is not 0% used; the data volume has one.
		expect([row?.memory, row?.memoryPeak, row?.disk]).toEqual([undefined, undefined, 0.4])
		expect(section?.fleetCapped).toEqual(["projects"])
		expect(markdown(listed)).toContain("The read stopped at its row limit for projects")
		expect(decode(InspectInfraOutput, inspected).fleetCapped).toBe(true)
	})

	it("answers an org without the integration with an empty list and one hint", async () => {
		rules.length = 0
		const results = await Promise.all(
			Arr.map(["aws_resources", "gcp_workloads", "supabase_projects"] as const, (kind) =>
				runToolDirect(rt, "list_infra", { ...QUIET_WINDOW, kind }),
			),
		)
		rules.push(...CONNECTED)
		const texts = Arr.map(results, markdown)
		expect(Arr.map(results, (result) => result.isError ?? false)).toEqual([false, false, false])
		expect(Arr.map(results, (result) => decode(ListInfraOutput, result).sections[0]?.rows)).toEqual([
			[],
			[],
			[],
		])
		expect(texts[0]).toContain("No AWS resources reported in this window.")
		expect(texts[1]).toContain("- Google Cloud workloads come from the Google Cloud integration")
		expect(texts[2]).toContain("list_integrations")
		// One hint line each, and no notice about other kinds that were never read.
		expect(
			Arr.map(texts, (text) => Arr.filter(Str.split("\n")(text), Str.startsWith("- ")).length),
		).toEqual([2, 2, 2])
		expect(Arr.some(texts, Str.includes("Note:"))).toBe(false)
	})
})

describe("inspect_infra cloud kinds", () => {
	it("shows an RDS database over the window and names the others that share its name", async () => {
		const result = await call("inspect_infra", { kind: "aws_resource", name: CLOUD_WORLD.hotDatabase })
		const output = decode(InspectInfraOutput, result)
		expect(output.found).toBe(true)
		expect(output.entity?.region).toBe(CLOUD_WORLD.hotDatabaseRegion)
		expect(output.details?.["Same name"]).toContain("us-east-1")
		const cpu = output.series.find((s) => s.label === "aws.rds.cpu_utilization")
		expect(cpu?.unit).toBe("fraction")
		expect(cpu?.max).toBeCloseTo(0.9667, 3)
		expect(cpu?.change).toBeGreaterThan(0)
		const text = markdown(result)
		expect(text).toContain("Status: warn: CPU or memory above 80%")
		expect(text).toContain("Account: 111122223333")
		// A falling CPU on a managed database is not a restart.
		expect(text).not.toContain("restart")
	})

	it("shows a Cloud Run service's requests by response class and its p95", async () => {
		const output = decode(
			InspectInfraOutput,
			await call("inspect_infra", { kind: "gcp_workload", name: CLOUD_WORLD.cloudRunService }),
		)
		expect(Arr.map(output.series, (s) => [s.label, s.group, s.unit])).toEqual([
			["gcp.cloud_run.requests per bucket", "2xx", "count"],
			["gcp.cloud_run.requests per bucket", "5xx", "count"],
			["gcp.cloud_run.request.duration", "p95", "seconds"],
		])
		expect(output.series[1]?.change).toBeGreaterThan(0)
	})

	it("shows a Supabase project's volume filling and points at its logs", async () => {
		const result = await call("inspect_infra", {
			kind: "supabase_project",
			name: CLOUD_WORLD.supabaseProject,
		})
		const output = decode(InspectInfraOutput, result)
		const volume = output.series.find((s) => s.label === "data volume used")
		expect(volume?.max).toBeCloseTo(0.9192, 3)
		expect(volume?.change).toBeGreaterThan(0)
		const text = markdown(result)
		expect(text).toContain("WARN+ logs: 31")
		expect(text).toContain(
			`query_data source="logs" kind="timeseries" group_by="severity" attribute_key="supabase.project.ref" attribute_value="${CLOUD_WORLD.supabaseProject}"`,
		)
		expect(text).toContain(
			String.raw`search_logs attribute_filters="[{\"key\":\"supabase.project.ref\",\"value\":\"${CLOUD_WORLD.supabaseProject}\",\"scope\":\"resource\"}]"`,
		)
		// Polled logs come with no spans of the project's own.
		expect(text).not.toContain("search_traces")
	})

	it("says a fleet read that stopped at its limit may hold the missing name", async () => {
		rules.length = 0
		rules.push(...awsCappedSqsRules())
		const [inspected, listed, searched] = await Promise.all([
			runToolDirect(rt, "inspect_infra", { ...CAPPED_WINDOW, kind: "aws_resource", name: "zz-queue" }),
			runToolDirect(rt, "list_infra", { ...CAPPED_WINDOW, kind: "aws_resources" }),
			runToolDirect(rt, "list_infra", { ...CAPPED_WINDOW, kind: "aws_resources", search: "zz-queue" }),
		])
		rules.length = 0
		rules.push(...CONNECTED)
		const output = decode(InspectInfraOutput, inspected)
		expect([output.found, output.fleetCapped]).toEqual([false, true])
		expect(markdown(inspected)).toContain("the read stopped at its row limit, so it may still exist")
		expect(decode(ListInfraOutput, listed).sections[0]?.fleetCapped).toEqual(["sqs"])
		expect(markdown(listed)).toContain("The read stopped at its row limit for sqs")
		// A search with no match says the same instead of a bare "nothing matched".
		expect(markdown(searched)).toContain("a name missing here may still exist")
	})
})

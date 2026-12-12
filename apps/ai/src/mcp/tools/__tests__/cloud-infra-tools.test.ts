/** AWS resources, Google Cloud workloads and Supabase projects through list_infra and inspect_infra. */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { DateTime, Schema, Array as Arr, String as Str } from "effect"
import { gcpInfraMetrics } from "@maple/domain/gcp-infra"
import { InspectInfraOutput, ListInfraOutput } from "@maple/domain/mcp-outputs"
import type { McpToolResult } from "../types"
import { cappedWithoutMatch } from "../../lib/infra-render"
import { gcpSeries } from "../../lib/infra-cloud"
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

const reading = (
	row: { readonly readings?: ReadonlyArray<{ readonly metric: string }> } | undefined,
	metric: string,
) => Arr.findFirst(row?.readings ?? [], (r) => r.metric === metric)

describe("list_infra cloud kinds", () => {
	it("lists AWS resources of every tab, what the page flags first", async () => {
		const result = await call("list_infra", { kind: "aws_resources" })
		const output = decode(ListInfraOutput, result)
		expect(output.reporting).toEqual(["aws_resources"])
		const rows = output.sections[0]?.rows ?? []
		expect(Arr.map(rows, (row) => [row.name, row.resourceType, row.region])).toEqual([
			[CLOUD_WORLD.failingFunction, "lambda", "eu-west-1"],
			[CLOUD_WORLD.hotDatabase, "rds", CLOUD_WORLD.hotDatabaseRegion],
			[CLOUD_WORLD.idleDatabase, "rds", CLOUD_WORLD.hotDatabaseRegion],
			[CLOUD_WORLD.ecsService, "ecs", "eu-west-1"],
			[CLOUD_WORLD.hotDatabase, "rds", "us-east-1"],
		])
		expect(rows[0]?.attention).toBe("crit: errors at 1% of invocations or more")
		expect(rows[1]?.project).toBe(CLOUD_WORLD.account)
		const text = markdown(result)
		// CloudWatch percent reads as a share: mean first, then the highest point.
		expect(text).toContain("aws.rds.cpu_utilization 92.00% (peak 97.00%)")
		expect(text).toContain(
			`inspect_infra kind="aws_resource" name="${CLOUD_WORLD.failingFunction}" resource_type="lambda" region="eu-west-1" project="${CLOUD_WORLD.account}"`,
		)
	})

	it("keeps one tab and one region of AWS", async () => {
		const output = decode(
			ListInfraOutput,
			await call("list_infra", { kind: "aws_resources", resource_type: "rds", region: "us-east-1" }),
		)
		expect(Arr.map(output.sections[0]?.rows ?? [], (row) => [row.name, row.region])).toEqual([
			[CLOUD_WORLD.hotDatabase, "us-east-1"],
		])
	})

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

	it("says how many flagged AWS resources a cut list left out", async () => {
		const result = await call("list_infra", { kind: "aws_resources", limit: 1 })
		expect(decode(ListInfraOutput, result).sections[0]?.summary?.flagged).toBe(2)
		const text = markdown(result)
		expect(text).toContain('2 flagged crit or warn (status="hot" lists them)')
		expect(text).toContain("1 flagged not shown")
	})

	it("carries an ECS service's cluster into the inspect call", async () => {
		const result = await call("list_infra", { kind: "aws_resources", search: CLOUD_WORLD.ecsService })
		expect(markdown(result)).toContain(
			`inspect_infra kind="aws_resource" name="${CLOUD_WORLD.ecsService}" resource_type="ecs" cluster="${CLOUD_WORLD.ecsCluster}" region="eu-west-1" project="${CLOUD_WORLD.account}"`,
		)
	})

	it("reads a tab with no resources as no match, not as a missing integration", async () => {
		const result = await call("list_infra", { kind: "aws_resources", resource_type: "sqs" })
		expect(decode(ListInfraOutput, result).reporting).toEqual(["aws_resources"])
		const text = markdown(result)
		expect(text).toContain("Nothing matched these filters.")
		expect(text).not.toContain("No AWS resources reported")
	})

	it("refuses a tab of the other cloud and names the kind that lists it, connected or not", async () => {
		const connected = await call("list_infra", { kind: "aws_resources", resource_type: "cloudRun" })
		rules.length = 0
		const unconnected = await runToolDirect(rt, "list_infra", {
			...QUIET_WINDOW,
			kind: "gcp_workloads",
			resource_type: "lambda",
		})
		rules.push(...CONNECTED)
		expect([connected.isError, unconnected.isError]).toEqual([true, true])
		expect(markdown(connected)).toContain('list_infra kind="gcp_workloads" resource_type="cloudRun"')
		expect(markdown(connected)).not.toContain("No AWS resources reported")
		expect(markdown(unconnected)).toContain('list_infra kind="aws_resources" resource_type="lambda"')
		expect(markdown(unconnected)).not.toContain("come from the Google Cloud integration")
	})

	it("refuses a filter a cloud kind's rows do not carry, instead of an empty list", async () => {
		const supabase = await call("list_infra", { kind: "supabase_projects", region: "us-east-1" })
		const aws = await call("list_infra", { kind: "aws_resources", namespace: "default" })
		expect([supabase.isError, aws.isError]).toEqual([true, true])
		expect(markdown(supabase)).toContain('kind="supabase_projects" takes search, status')
		expect(markdown(aws)).toContain("cannot be filtered by namespace")
		expect(markdown(aws)).toContain("takes cluster, resource_type, region, project, search, status")
	})

	it("inspect_infra refuses a tab of the other cloud and names the kind that has it", async () => {
		const result = await call("inspect_infra", {
			kind: "gcp_workload",
			name: CLOUD_WORLD.cloudRunService,
			resource_type: "ec2",
		})
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain('resource_type="ec2" is a tab of kind="aws_resource"')
	})

	it("says Google Cloud workloads are not judged when status is passed", async () => {
		const text = markdown(await call("list_infra", { kind: "gcp_workloads", status: "hot" }))
		expect(text).toContain("Note: Google Cloud workloads are not judged against a threshold")
	})

	it("lists Google Cloud workloads with one reading per curated metric", async () => {
		const result = await call("list_infra", { kind: "gcp_workloads" })
		const row = decode(ListInfraOutput, result).sections[0]?.rows[0]
		expect([row?.name, row?.resourceType, row?.project, row?.region]).toEqual([
			CLOUD_WORLD.cloudRunService,
			"cloudRun",
			CLOUD_WORLD.gcpProject,
			CLOUD_WORLD.gcpRegion,
		])
		// A counter adds up its response classes; a percentile metric shows its p95.
		expect(reading(row, "gcp.cloud_run.requests")).toMatchObject({ value: { value: 91_200 } })
		expect(reading(row, "gcp.cloud_run.request.duration")).toMatchObject({
			value: { unit: "seconds", quantile: "0.95" },
		})
		// A gauge split by a label has no single value for the list.
		expect(reading(row, "gcp.cloud_run.container.instance.count")._tag).toBe("None")
		expect(markdown(result)).toContain(
			`inspect_infra kind="gcp_workload" name="${CLOUD_WORLD.cloudRunService}" resource_type="cloudRun" region="${CLOUD_WORLD.gcpRegion}" project="${CLOUD_WORLD.gcpProject}"`,
		)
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

	it("picks the database in the region asked for", async () => {
		const output = decode(
			InspectInfraOutput,
			await call("inspect_infra", {
				kind: "aws_resource",
				name: CLOUD_WORLD.hotDatabase,
				resource_type: "rds",
				region: "us-east-1",
			}),
		)
		expect(output.entity?.region).toBe("us-east-1")
		expect(output.details?.["Same name"]).toBeUndefined()
		expect(output.series.find((s) => s.label === "aws.rds.cpu_utilization")?.max).toBeCloseTo(0.4, 3)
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

	it("keeps a capped fleet's warning when only another kind matches the search", () => {
		const row = { name: CLOUD_WORLD.cloudRunService }
		const notices = cappedWithoutMatch([
			{ kind: "aws_resources", rows: [], truncated: false, fleetCapped: ["sqs"] },
			{ kind: "gcp_workloads", rows: [row], truncated: false, fleetCapped: ["cloudRun"] },
			{ kind: "supabase_projects", rows: [], truncated: false },
		])
		// The matched section prints its own warning; the one with no rows is not shown at all.
		expect(notices).toHaveLength(1)
		expect(notices[0]).toContain(
			"No AWS resources matched, but the read stopped at its row limit for sqs",
		)
	})

	it("keeps a series of every metric when label values run past the series cap", () => {
		const bucket = DateTime.makeUnsafe("2026-06-01T08:00:00Z")
		const names = Arr.dedupe(Arr.map(gcpInfraMetrics("cloudSql"), (metric) => metric.name))
		// Two label values per metric is more series than one entity shows. A percentile metric
		// prints its label as `p50`; the others print it as sent.
		const { series, omitted } = gcpSeries(
			"cloudSql",
			Arr.flatMap(names, (metric) => [
				{ bucket, metric, label: "0.5", total: 10, samples: 1 },
				{ bucket, metric, label: "0.95", total: 5, samples: 1 },
			]),
		)
		expect(series.length).toBeLessThan(names.length * 2)
		expect(omitted).toBe(names.length * 2 - series.length)
		const shown = (groups: ReadonlyArray<string>) =>
			Arr.filter(series, (s) => Arr.contains(groups, s.group ?? "")).length
		expect(shown(["0.5", "p50"])).toBe(names.length)
		expect(shown(["0.95", "p95"])).toBe(series.length - names.length)
	})

	it("says how many label values an inspect left out", async () => {
		// Six response classes: more than one metric shows.
		rules.unshift({
			match: (sql) => Str.includes(" AS bucket")(sql) && Str.includes("'gcp.cloud_run.requests'")(sql),
			rows: Arr.map(["1xx", "2xx", "3xx", "4xx", "5xx", "unknown"], (label, index) => ({
				bucket: "2026-08-01 08:00:00",
				metric: "gcp.cloud_run.requests",
				label,
				total: 100 * (index + 1),
				samples: 30,
			})),
		})
		const result = await runToolDirect(rt, "inspect_infra", {
			...CAPPED_WINDOW,
			kind: "gcp_workload",
			name: CLOUD_WORLD.cloudRunService,
		})
		rules.shift()
		const output = decode(InspectInfraOutput, result)
		expect(Arr.map(output.series, (s) => s.group)).toEqual(["unknown", "5xx", "4xx", "3xx"])
		expect(output.seriesOmitted).toBe(2)
		expect(markdown(result)).toContain("2 more label values are not shown")
	})

	it("points at list_infra when the resource does not exist", async () => {
		const result = await call("inspect_infra", { kind: "aws_resource", name: "no-such-db" })
		const output = decode(InspectInfraOutput, result)
		expect([output.found, output.fleetCapped]).toEqual([false, undefined])
		expect(markdown(result)).toContain('list_infra kind="aws_resources" search="no-such-db"')
	})
})

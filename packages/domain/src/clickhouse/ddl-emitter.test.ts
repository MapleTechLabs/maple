import { Effect, Option, Array as Arr, String as Str } from "effect"
import { describe, expect, it } from "vitest"

import { ORG_FEATURE_USAGE_FEATURES } from "../tinybird/datasources"
import { buildTinybirdProjectManifest } from "../tinybird/project-manifest"
import {
	emitCreateTable,
	emitJsonPathSpec,
	emitProjectDdl,
	extractColumnDefinition,
	isSelfManagedDatasource,
	isSelfManagedPipe,
} from "./ddl-emitter"

it("ClickHouse DDL emitter", async () => {
	{
		// emits a CREATE TABLE for every datasource and a CREATE MATERIALIZED VIEW for every pipe
		const manifest = Effect.runSync(buildTinybirdProjectManifest)
		const stmts = emitProjectDdl(manifest)
		const datasources = Arr.filter(manifest.datasources, isSelfManagedDatasource)
		const pipes = Arr.filter(manifest.pipes, isSelfManagedPipe)

		expect(stmts.length).toBe(datasources.length + pipes.length)
		expect(Arr.filter(stmts, (s) => Str.startsWith("CREATE TABLE")(s)).length).toBe(datasources.length)
		expect(Arr.filter(stmts, (s) => Str.startsWith("CREATE MATERIALIZED VIEW")(s)).length).toBe(
			pipes.length,
		)
		// Tinybird-only datasources and the views into them stay out of self-managed copies
		expect(Arr.some(stmts, (s) => Str.includes("org_feature_usage_daily")(s))).toBe(false)
		expect(
			Arr.map(
				Arr.filter(manifest.datasources, (ds) => !isSelfManagedDatasource(ds)),
				(ds) => ds.name,
			),
		).toEqual(["org_feature_usage_daily"])
		// One view per feature, each writing only to org_feature_usage_daily.
		expect(manifest.pipes.length - pipes.length).toBe(ORG_FEATURE_USAGE_FEATURES.length)
	}
	{
		// strips Tinybird `json:$.path` annotations from column definitions
		const manifest = Effect.runSync(buildTinybirdProjectManifest)
		const traces = Option.getOrUndefined(
			Arr.findFirst(manifest.datasources, (ds) => ds.name === "traces"),
		)
		expect(traces).toBeDefined()

		const ddl = emitCreateTable(traces!)
		expect(ddl).not.toContain("`json:")
		expect(ddl).toContain("OrgId LowCardinality(String)")
		expect(ddl).toContain("ORDER BY (OrgId, ServiceName, toStartOfFiveMinutes(Timestamp), TraceId)")
		expect(ddl).toContain("PARTITION BY toDate(Timestamp)")
		expect(ddl).toContain("TTL toDate(Timestamp) + INTERVAL 30 DAY")
	}
	{
		// keeps one period per table where the managed warehouse expires each row on its own
		const manifest = Effect.runSync(buildTinybirdProjectManifest)
		const productEvents = Option.getOrUndefined(
			Arr.findFirst(manifest.datasources, (ds) => ds.name === "product_events"),
		)
		expect
			.soft(productEvents?.content)
			.toContain('ENGINE_TTL "toDate(Timestamp) + toIntervalDay(RetentionDays)"')

		const ddl = emitCreateTable(productEvents!)
		expect.soft(ddl).toContain("RetentionDays UInt16 DEFAULT 365")
		expect.soft(ddl).toContain("PARTITION BY toDate(Timestamp)\n")
		expect.soft(ddl).toContain("TTL toDate(Timestamp) + INTERVAL 365 DAY")
	}
	{
		// keeps generated DDL portable while text indexes are reconciled separately
		const manifest = Effect.runSync(buildTinybirdProjectManifest)
		const logs = Option.getOrUndefined(Arr.findFirst(manifest.datasources, (ds) => ds.name === "logs"))

		const portable = emitCreateTable(logs!)
		expect(portable).toContain("INDEX idx_lower_body lower(Body) TYPE tokenbf_v1")
		expect(portable).not.toContain("TYPE text(")
	}
	{
		// emits a JSONPath spec mapping each ingested column to its $.path
		const manifest = Effect.runSync(buildTinybirdProjectManifest)
		const logs = Option.getOrUndefined(Arr.findFirst(manifest.datasources, (ds) => ds.name === "logs"))
		expect(logs).toBeDefined()

		const spec = emitJsonPathSpec(logs!)
		const orgId = Option.getOrUndefined(Arr.findFirst(spec, (c) => c.column === "OrgId"))
		expect(orgId?.jsonPath).toBe("$.resource_attributes.maple_org_id")
		const body = Option.getOrUndefined(Arr.findFirst(spec, (c) => c.column === "Body"))
		expect(body?.jsonPath).toBe("$.body")
		// ClickHouse-only columns are never ingested, so the spec leaves them out.
		expect(Arr.some(spec, (c) => c.column === "ResourceAttributeItems")).toBe(false)

		// Datasources populated only by MVs (e.g. service_usage) have no JSONPaths.
		const serviceUsage = Option.getOrUndefined(
			Arr.findFirst(manifest.datasources, (ds) => ds.name === "service_usage"),
		)
		const serviceUsageSpec = emitJsonPathSpec(serviceUsage!)
		expect(Arr.every(serviceUsageSpec, (c) => c.jsonPath === null)).toBe(true)
	}
})

describe("extractColumnDefinition", () => {
	const SIMPLE = `CREATE TABLE IF NOT EXISTS service_overview_spans (
    OrgId LowCardinality(String),
    Timestamp DateTime,
    ServiceName LowCardinality(String),
    SampleRate Float64 DEFAULT 1
)
ENGINE = MergeTree
PARTITION BY toDate(Timestamp)
ORDER BY (OrgId, ServiceName, Timestamp)`

	it("returns a plain-type column line when there's no DEFAULT and returns null for non-CREATE-TABLE input", () => {
		expect.soft(extractColumnDefinition(SIMPLE, "OrgId")).toBe("OrgId LowCardinality(String)")

		expect
			.soft(extractColumnDefinition("CREATE MATERIALIZED VIEW foo TO bar AS SELECT 1", "OrgId"))
			.toBeNull()
		expect.soft(extractColumnDefinition("not sql at all", "OrgId")).toBeNull()
	})
})

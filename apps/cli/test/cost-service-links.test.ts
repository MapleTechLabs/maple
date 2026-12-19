// Cost per telemetry service on the real ClickHouse engine (chDB): the org's service links resolve
// each cost row's service inside the read, so grouping and filtering by service follow the links.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CH } from "@maple/query-engine"
import { normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import { decodeJsonEachRow } from "@maple/local-server/chdb-rows"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { OrgId } from "@maple/domain"
import {
	COST_FILTER_MAX_VALUE_LENGTH,
	COST_FILTER_MAX_VALUES,
	COST_SERVICE_LINKS_MAX,
	COST_SERVICE_LINKS_MAX_BYTES,
	costServiceLinkBytes,
	COST_SERVICE_NAME_MAX_LENGTH,
	type CostServiceLinkRule,
	sqlLiteralBytes,
} from "@maple/domain/cost"
import { Array as Arr, Schema, String as Str } from "effect"
import { describeWithChdb } from "./libchdb-test-support"

const ORG = "org_cost_links"
const PULLED = "2026-11-20 06:00:00.000"

const decode = decodeJsonEachRow(
	Schema.Struct({ key: Schema.String, cost: CH.CHNumber, previousCost: CH.CHNumber }),
)

interface Seed {
	readonly day: string
	readonly provider: string
	readonly account: string
	readonly cloudService: string
	readonly resource: string
	readonly serviceName?: string
	readonly cost: number
}

const seeds: ReadonlyArray<Seed> = [
	// A Vercel project the org links to its service by resource.
	{
		day: "2026-11-18",
		provider: "vercel",
		account: "team_1",
		cloudService: "Function Duration",
		resource: "web",
		cost: 10,
	},
	{
		day: "2026-11-19",
		provider: "vercel",
		account: "team_1",
		cloudService: "Function Duration",
		resource: "web",
		cost: 5,
	},
	// Another project of the same team: no link of its own, so the account's link takes it.
	{
		day: "2026-11-19",
		provider: "vercel",
		account: "team_1",
		cloudService: "Edge Requests",
		resource: "docs",
		cost: 3,
	},
	// A product linked whole, with a resource linked elsewhere: the resource's link wins.
	{
		day: "2026-11-19",
		provider: "cloudflare",
		account: "cf_1",
		cloudService: "Workers",
		resource: "",
		cost: 7,
	},
	{
		day: "2026-11-19",
		provider: "cloudflare",
		account: "cf_1",
		cloudService: "Workers",
		resource: "ingest-worker",
		cost: 2,
	},
	// A row the provider already attributes keeps its own service over any link.
	{
		day: "2026-11-19",
		provider: "gcp",
		account: "proj_1",
		cloudService: "Cloud Run",
		resource: "web",
		serviceName: "billing",
		cost: 4,
	},
	// Nothing links this one.
	{
		day: "2026-11-19",
		provider: "openai",
		account: "org_ai",
		cloudService: "gpt-5",
		resource: "proj_x",
		cost: 6,
	},
	// A value with a quote in it is matched as text, not read as SQL.
	{
		day: "2026-11-19",
		provider: "github",
		account: "gh_1",
		cloudService: "Actions",
		resource: "o''brien",
		cost: 1,
	},
	// The period before the window.
	{
		day: "2026-11-15",
		provider: "vercel",
		account: "team_1",
		cloudService: "Function Duration",
		resource: "web",
		cost: 1,
	},
]

const links: ReadonlyArray<CostServiceLinkRule> = [
	{ match: "resource", value: "web", serviceName: "storefront" },
	{ match: "resource", value: "ingest-worker", serviceName: "ingest" },
	{ match: "account", value: "team_1", serviceName: "marketing" },
	{ match: "cloud_service", value: "Workers", serviceName: "edge" },
	{ match: "resource", value: "o'brien", serviceName: "it's-ci" },
]

const toRow = (seed: Seed) =>
	`('${ORG}', 'src_${seed.provider}', '${seed.provider}', '${seed.account}', '${seed.day} 00:00:00', '${seed.cloudService}', '', '', '', '${seed.resource}', '', '${seed.serviceName ?? ""}', 'usage', 'billed', 'USD', ${seed.cost}, ${seed.cost}, ${seed.cost}, 0, '', map(), 0, '${PULLED}')`

const params = {
	orgId: Schema.decodeSync(OrgId)(ORG),
	previousStartDate: "2026-11-14 00:00:00",
	startDate: "2026-11-17 00:00:00",
	endDate: "2026-11-19 00:00:00",
}

describeWithChdb("cost by service on chDB", () => {
	let root: string
	let db: Chdb

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-cost-links-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		db.exec(`INSERT INTO cost_daily VALUES ${Arr.join(Arr.map(seeds, toRow), ", ")}`)
	})

	afterAll(() => {
		db?.close()
		if (root) rmSync(root, { recursive: true, force: true })
	})

	const breakdown = (opts: Omit<CH.CostBreakdownOpts, "dimension">) => {
		const compiled = CH.compileUnsafe(
			CH.costBreakdownQuery({ ...opts, dimension: "service", currency: "USD" }),
			params,
		)
		return Arr.map(decode(db.query(normalizeSqlForClickHouseClient(compiled.sql))), (row) => [
			row.key,
			row.cost,
			row.previousCost,
		])
	}

	test("each row takes its own service, else its resource's link, then its cloud service's, then its account's", () => {
		expect(breakdown({ serviceLinks: links })).toEqual([
			["storefront", 15, 1],
			["edge", 7, 0],
			["", 6, 0],
			["billing", 4, 0],
			["marketing", 3, 0],
			["ingest", 2, 0],
			["it's-ci", 1, 0],
		])

		// without links every row but the attributed one is unassigned
		expect(breakdown({})).toEqual([
			["", 34, 1],
			["billing", 4, 0],
		])

		{
			// a filter by service narrows to the rows its links resolve to
			const compiled = CH.compileUnsafe(
				CH.costTotalsQuery({
					serviceLinks: links,
					values: { service: ["storefront", "edge"] },
					currency: "USD",
				}),
				params,
			)
			const [totals] = decodeJsonEachRow(
				Schema.Struct({ cost: CH.CHNumber, previousCost: CH.CHNumber }),
			)(db.query(normalizeSqlForClickHouseClient(compiled.sql)))
			expect(totals).toEqual({ cost: 22, previousCost: 1 })
		}
		{
			// an org at the link cap, every value as long as a link takes, still reads by service
			const long = (prefix: string, i: number, length: number) =>
				Str.padEnd(length, "x")(`${prefix}${i}`)
			const atCap: ReadonlyArray<CostServiceLinkRule> = [
				...links,
				...Arr.makeBy(COST_SERVICE_LINKS_MAX - links.length, (i) => ({
					match: "resource" as const,
					value: long(
						"arn:aws:lambda:us-east-1:123456789012:function:",
						i,
						COST_FILTER_MAX_VALUE_LENGTH,
					),
					serviceName: long("svc-", i, COST_SERVICE_NAME_MAX_LENGTH),
				})),
			]
			const compiled = CH.compileUnsafe(
				CH.costTotalsQuery({
					serviceLinks: atCap,
					values: { service: ["storefront"] },
					currency: "USD",
				}),
				params,
			)
			// ClickHouse refuses a query over `max_query_size` (256 KiB by default), counted in bytes.
			expect(new TextEncoder().encode(compiled.sql).length).toBeLessThan(262_144)
			const [totals] = decodeJsonEachRow(Schema.Struct({ cost: CH.CHNumber }))(
				db.query(normalizeSqlForClickHouseClient(compiled.sql)),
			)
			expect(totals?.cost).toBe(15)
		}
		{
			// a charge with no service and one the provider attributes stay two charges when a link names that service
			db.exec(
				`INSERT INTO cost_daily VALUES ${Arr.join(
					[
						toRow({
							day: "2026-11-19",
							provider: "aws",
							account: "acct",
							cloudService: "EC2",
							resource: "i-shared",
							cost: 10,
						}),
						toRow({
							day: "2026-11-19",
							provider: "aws",
							account: "acct",
							cloudService: "EC2",
							resource: "i-shared",
							serviceName: "api",
							cost: 20,
						}),
					],
					", ",
				)}`,
			)
			const compiled = CH.compileUnsafe(
				CH.costTotalsQuery({
					serviceLinks: [{ match: "resource", value: "i-shared", serviceName: "api" }],
					values: { service: ["api"] },
					currency: "USD",
				}),
				params,
			)
			const [totals] = decodeJsonEachRow(Schema.Struct({ cost: CH.CHNumber }))(
				db.query(normalizeSqlForClickHouseClient(compiled.sql)),
			)
			expect(totals?.cost).toBe(30)
		}
	})
	test("an org at the link cap with values the SQL escapes most still fits a query", () => {
		{
			// Each `;` is written as `\\x3B`: a three-digit index and 74 of them come to 299 bytes.
			const atCap: ReadonlyArray<CostServiceLinkRule> = Arr.makeBy(COST_SERVICE_LINKS_MAX, (i) => ({
				match: "resource" as const,
				value: `${String(i)}${Str.repeat(74)(";")}`,
				serviceName: `${String(i)}${Str.repeat(25)("'\\")}`,
			}))
			expect(
				Arr.every(atCap, (link) => sqlLiteralBytes(link.value) <= COST_FILTER_MAX_VALUE_LENGTH),
			).toBe(true)
			expect(
				Arr.every(atCap, (link) => sqlLiteralBytes(link.serviceName) <= COST_SERVICE_NAME_MAX_LENGTH),
			).toBe(true)
			const compiled = CH.compileUnsafe(
				CH.costTotalsQuery({
					serviceLinks: atCap,
					values: { service: ["storefront"] },
					currency: "USD",
				}),
				params,
			)
			expect(new TextEncoder().encode(compiled.sql).length).toBeLessThan(262_144)
			expect(() => db.query(normalizeSqlForClickHouseClient(compiled.sql))).not.toThrow()
		}
		{
			// links at their byte budget and every filter at its cap still fit one read
			// The links an org can save before the budget refuses one: distinct 250-byte values, long names.
			const candidates = Arr.makeBy(COST_SERVICE_LINKS_MAX, (i) => ({
				match: "resource" as const,
				value: Str.padEnd(250, "v")(`res-${i}-`),
				serviceName: Str.padEnd(COST_SERVICE_NAME_MAX_LENGTH, "s")(`svc-${i}-`),
			}))
			const atBudget = Arr.reduce(candidates, Arr.empty<CostServiceLinkRule>(), (kept, link) =>
				Arr.reduce(
					kept,
					costServiceLinkBytes(link),
					(sum, held) => sum + costServiceLinkBytes(held),
				) <= COST_SERVICE_LINKS_MAX_BYTES
					? [...kept, link]
					: kept,
			)
			// Every dimension filtered by as many values, as long, as a read takes.
			const full = (dimension: string) =>
				Arr.makeBy(COST_FILTER_MAX_VALUES, (i) =>
					Str.padEnd(COST_FILTER_MAX_VALUE_LENGTH, "f")(`${dimension}-${i}-`),
				)
			const values = {
				provider: full("provider"),
				account: full("account"),
				cloud_service: full("cloud_service"),
				service_category: full("service_category"),
				usage_type: full("usage_type"),
				region: full("region"),
				resource: full("resource"),
				service: full("service"),
			}
			const compiled = CH.compileUnsafe(
				CH.costTotalsQuery({ serviceLinks: atBudget, values, currency: "USD" }),
				params,
			)
			expect(new TextEncoder().encode(compiled.sql).length).toBeLessThan(262_144)
			expect(() => db.query(normalizeSqlForClickHouseClient(compiled.sql))).not.toThrow()
		}
	})
})

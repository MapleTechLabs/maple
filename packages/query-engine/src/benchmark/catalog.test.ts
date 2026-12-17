import { Effect, Array as Arr, Record as Rec, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import * as Predicate from "effect/Predicate"
import { warehouseQueries } from "@maple/domain"
import {
	collectBuilderCatalog,
	collectPipeCatalog,
	collectQuerySpecCatalog,
	collectQueryCatalog,
	mergeQueryCatalogs,
	suiteFromCatalog,
	dedupeByFingerprint,
	pipeFixtures,
	pipePathReachesAnnualRoute,
	querySpecFixtures,
	routeCoverage,
	uncoveredPipes,
	UNDECODED_QUERIES,
	undecodedColumns,
	undecodedQueries,
	unsplicedTwoTierQueries,
} from "./catalog"
import { builderFixtures } from "./builders"
import * as EffectOrmClickhouse from "@maple-dev/effect-orm/clickhouse"
import * as CH from "../ch"
import * as activityQueries from "../ch/queries/activity"
import * as aiEvaluationQueries from "../ch/queries/ai-evaluations"
import * as traceGenAiQueries from "../ch/queries/trace-genai"
import * as alertCheckQueries from "../ch/queries/alert-checks"
import * as ciRunsQueries from "../ch/queries/ci-runs"
import * as auditLogQueries from "../ch/queries/audit-log"
import * as auditTrailQueries from "../ch/queries/audit-trail"
import * as cancellationEvidenceQueries from "../ch/queries/cancellation-evidence"
import * as anomalyQueries from "../ch/queries/anomaly"
import * as attributeKeyQueries from "../ch/queries/attribute-keys"
import * as awsIngestQueries from "../ch/queries/aws-ingest"
import * as containerQueries from "../ch/queries/containers"
import * as errorQueries from "../ch/queries/errors"
import * as infraQueries from "../ch/queries/infra"
import * as ingestRulePreviewQueries from "../ch/queries/ingest-rule-preview"
import * as livenessQueries from "../ch/queries/liveness"
import * as signalPresenceQueries from "../ch/queries/signal-presence"
import * as sourceUsageQueries from "../ch/queries/source-usage"
import * as logQueries from "../ch/queries/logs"
import * as mcpQueries from "../ch/queries/mcp"
import * as userQueries from "../ch/queries/users"
import * as userAnalyticsQueries from "../ch/queries/user-analytics"
import * as metricQueries from "../ch/queries/metrics"
import * as serviceInfraQueries from "../ch/queries/service-infra"
import * as serviceMapRollupQueries from "../ch/queries/service-map-rollup"
import * as serviceMapQueries from "../ch/queries/service-map"
import * as serviceEndpointQueries from "../ch/queries/service-endpoints"
import * as serviceApiQueries from "../ch/queries/service-api"
import * as serviceEndpointDetailQueries from "../ch/queries/service-endpoint-details"
import * as serviceOperationQueries from "../ch/queries/service-operations"
import * as prReviewQueries from "../ch/queries/pr-review"
import * as profileQueries from "../ch/queries/profiles"
import * as promqlQueries from "../ch/queries/promql"
import * as serviceQueries from "../ch/queries/services"
import * as sloQueries from "../ch/queries/slos"
import * as deploymentTrafficQueries from "../ch/queries/deployment-traffic"
import * as releaseQueries from "../ch/queries/releases"
import * as costQueries from "../ch/queries/cost"
import * as searchConsoleQueries from "../ch/queries/search-console"
import * as sessionEventQueries from "../ch/queries/session-events"
import * as sessionReplayQueries from "../ch/queries/session-replays"
import * as webAnalyticsQueries from "../ch/queries/web-analytics"
import * as webAnalyticsAiQueries from "../ch/queries/web-analytics-ai"
import * as securityTelemetryQueries from "../ch/queries/security-telemetry"
import * as cloudResourceQueries from "../ch/queries/cloud-resources"
import * as userActivityQueries from "../ch/queries/user-activity"
import * as personPropertiesQueries from "../ch/queries/person-properties"
import * as productEventQueries from "../ch/queries/product-events"
import * as productEventPathQueries from "../ch/queries/product-events-paths"
import * as productEventRetentionQueries from "../ch/queries/product-events-retention"
import * as productEventCohortQueries from "../ch/queries/product-events-cohort"
import * as productEventExploreQueries from "../ch/queries/product-events-explore"
import * as topOperationQueries from "../ch/queries/top-operations"
import * as traceQueries from "../ch/queries/traces"
import * as uptimeQueries from "../ch/queries/uptime"

// Builders that read across every tenant on purpose. Each must declare
// `.crossTenant()` and run through `WarehouseQueryService.crossOrgQuery`, which
// records a justification on the span. This list should stay tiny: it is the
// complete inventory of cross-tenant reads in the product.
const CROSS_ORG_BUILDERS: ReadonlySet<string> = new Set([
	"activeOrgsByErrorEventsQuery",
	"activeOrgsByTracesQuery",
	"activeOrgsByLogsQuery",
])

// These run on every PR with no ClickHouse. They guarantee the catalog the
// DESCRIBE sweep consumes is complete and actually compiles; the sweep itself
// (apps/api, needs a server) is what validates the SQL against the analyzer.
describe("sql catalog", () => {
	const pipeEntries = collectPipeCatalog()
	const specEntries = collectQuerySpecCatalog()
	const entries = Effect.runSync(collectQueryCatalog)

	it("exports the same compiled cases for replay without decoder internals", async () => {
		const suite = await Effect.runPromise(suiteFromCatalog(entries))
		expect(Arr.map(suite.samples, (sample) => sample.id)).toEqual(Arr.map(entries, (entry) => entry.id))
		expect(Arr.map(suite.samples, (sample) => sample.sampleSql)).toEqual(
			Arr.map(entries, (entry) => entry.sql),
		)
		for (const sample of suite.samples) expect(sample).not.toHaveProperty("compiled")
	})

	it("rejects duplicate case IDs when combining catalogs", async () => {
		await expect(Effect.runPromise(mergeQueryCatalogs(entries, entries))).rejects.toThrow(
			"Duplicate query case ID",
		)
	})

	it("compiles every fixture", () => {
		expect(pipeEntries.length).toBeGreaterThan(0)
		expect(specEntries.length).toBeGreaterThan(0)
		for (const entry of entries) {
			expect(entry.sql, entry.id).toBeTruthy()
			expect(Str.toUpperCase(entry.sql), entry.id).toContain("SELECT")
		}
	})

	// The wire contract is additive, so a new pipe is a new SQL shape nobody has
	// executed until a fixture exists for it.
	it("covers every name in warehouseQueries", () => {
		expect(uncoveredPipes(pipeEntries)).toEqual([])
	})

	// The tiling invariant, enforced structurally.
	//
	// Every query that unions a rollup tier with a raw tier must take its window
	// boundary from `rollup-splice`, because the two tiers have to cover the
	// window exactly once and a hand-written pair of inequalities that drift
	// apart produces wrong counts rather than an error. `serviceDbEdges` drifted
	// exactly this way and inflated every non-hour-aligned window by the whole
	// leading hour; it was invisible partly because it had no fixture here at all.
	//
	// The list is empty, not an allowlist. See `unsplicedTwoTierQueries`.
	it("splices every two-tier query through the shared boundary", () => {
		expect(
			unsplicedTwoTierQueries(entries),
			"these queries read a rollup AND a raw table but compute their own boundary — " +
				"use `utcInteriorConditions` / `edgeCondition` from ch/queries/rollup-splice",
		).toEqual([])
	})

	// Asserted exactly, not as a ceiling: a query that stops deriving a row
	// schema fails here, and so does one still listed after it starts. The
	// `decodeRows` identity cast is invisible at runtime, so this list is the
	// only place the product can see which of its queries validate nothing.
	it("decodes every query except the declared exceptions", () => {
		const columns = undecodedColumns(entries)
		const detail = Arr.join(
			Arr.map([...columns], ([name, cols]) => `  ${name} — untyped: ${Arr.join(cols, ", ")}`),
			"\n",
		)
		expect(undecodedQueries(entries), `undecoded queries and the columns to type:\n${detail}`).toEqual(
			[...UNDECODED_QUERIES].sort(),
		)
	})

	// A declared schema replaces the derived one wholesale, so one that has
	// fallen behind its SELECT keeps decoding — silently dropping a column it
	// forgot, or failing on the first row for a field the query no longer emits.
	// That is how a duplicate `serviceUsageRowSchema` sat seven columns behind
	// the canonical export. The builder holds both shapes and compares their
	// field names; this asserts the comparison is clean.
	it("keeps every declared row schema in step with its SELECT", () => {
		const drifted = Arr.map(
			Arr.filter(entries, (entry) => entry.compiled?.rowSchemaMismatch !== undefined),
			(entry) => {
				const mismatch = entry.compiled!.rowSchemaMismatch!
				return `  ${entry.source}:${entry.name} — undeclared: [${Arr.join(mismatch.undeclared, ", ")}] unselected: [${Arr.join(mismatch.unselected, ", ")}]`
			},
		)

		expect(
			drifted,
			`declared row schemas that no longer match their query:\n${Arr.join(drifted, "\n")}`,
		).toEqual([])
	})

	// The predecessor of this test asserted `entry.sql.toContain("OrgId")`, which
	// `SELECT count() AS OrgId ...` and `WHERE OrgId = 'x' OR 1=1` both satisfy.
	// Scope is now derived by the compiler from a top-level OrgId predicate, so
	// this asserts the derived fact rather than the presence of a substring.
	it("scopes every query to an org", () => {
		for (const entry of entries) {
			if (entry.compiled === undefined) continue
			const expected = CROSS_ORG_BUILDERS.has(entry.name) ? "cross-tenant" : "single-tenant"
			expect(entry.compiled.tenantScope, `${entry.id} tenant scope`).toBe(expected)
		}
	})

	// Two labelled fixtures of one pipe that produce identical SQL under the same
	// capabilities are testing the same shape twice — usually a param name typo,
	// so the variant silently never applied. (Across capability variants a
	// collapse is legitimate: a fixture with no attribute filter is unaffected by
	// index capabilities, and `dedupeByFingerprint` stops the sweep paying twice.)
	it("gives each labelled fixture of a pipe a distinct SQL shape", () => {
		const fingerprints = new Map<string, Set<string>>()
		const labels = new Map<string, Set<string>>()
		for (const entry of pipeEntries) {
			const key = `${entry.name}@${entry.capabilityLabel}`
			if (!fingerprints.has(key)) fingerprints.set(key, new Set())
			if (!labels.has(key)) labels.set(key, new Set())
			fingerprints.get(key)!.add(entry.fingerprint)
			labels.get(key)!.add(entry.label)
		}
		for (const [key, entryFingerprints] of fingerprints) {
			expect(entryFingerprints.size, `${key} fixtures collapse to the same SQL`).toBe(
				labels.get(key)!.size,
			)
		}
	})

	// The bug this harness exists for lived behind a routing predicate that no
	// test ever made true. One-sided coverage is the failure mode.
	it("exercises every routing predicate both ways", () => {
		const coverage = routeCoverage()
		expect(coverage.size).toBeGreaterThan(0)
		for (const [name, sides] of coverage) {
			expect(sides.true, `no fixture makes ${name} true`).toBeGreaterThan(0)
			expect(sides.false, `no fixture makes ${name} false`).toBeGreaterThan(0)
		}
	})

	it("routes the annual QuerySpec fixtures to the rollup union", () => {
		const annual = Arr.filter(specEntries, (entry) => entry.route === "traces_timeseries:annual")
		expect(annual.length).toBeGreaterThan(0)
		for (const entry of annual) {
			// Always spliced, never a single-tier read.
			// oxlint-disable-next-line test-slop/no-sql-text-pin -- the union is the raw/rollup splice
			expect(entry.sql, entry.id).toContain("UNION ALL")
			expect(entry.sql, entry.id).toContain("service_overview_spans")

			// Which interior tiers appear is decided by the bucket width, and the
			// rule is not cosmetic: an hourly row carries no position inside an hour,
			// so letting it answer a sub-hour bucket piles the whole hour onto the
			// bucket containing `:00`.
			// Longest match: several labels are prefixes of each other
			// (`traces-timeseries-annual` prefixes `…-annual-minutely-grouped`), and a
			// first-match lookup silently reads the wrong fixture's bucket width.
			const fixture = Arr.filter(querySpecFixtures, (candidate) =>
				Str.startsWith(`spec:${candidate.label}`)(entry.id),
			).sort((a, b) => b.label.length - a.label.length)[0]
			const query = fixture?.query
			const bucketSeconds =
				query !== undefined && "bucketSeconds" in query && typeof query.bucketSeconds === "number"
					? query.bucketSeconds
					: 0
			expect(bucketSeconds, `${entry.id} has no bucketSeconds`).toBeGreaterThan(0)

			if (bucketSeconds % 3600 === 0) {
				expect(entry.sql, entry.id).toContain("service_overview_hourly")
				expect(entry.sql, entry.id).toContain("service_overview_minutely")
			} else {
				expect(entry.sql, entry.id).toContain("service_overview_minutely")
				expect(entry.sql, entry.id).not.toContain("service_overview_hourly")
			}
		}
	})

	it("routes the annual custom_traces_timeseries pipe fixtures to both rollup tiers", () => {
		expect(pipePathReachesAnnualRoute()).toBe(true)
	})

	it("dedupes to fewer fingerprints than fixtures", () => {
		const unique = dedupeByFingerprint(entries)
		expect(unique.length).toBeGreaterThan(warehouseQueries.length - 1)
		expect(unique.length).toBeLessThanOrEqual(entries.length)
	})

	it("declares fixtures only for known pipes", () => {
		const known = new Set<string>(warehouseQueries)
		for (const fixture of pipeFixtures) {
			expect(known.has(fixture.pipe), `unknown pipe ${fixture.pipe}`).toBe(true)
		}
	})
})

// Builder coverage — the third entry surface.
//
// Every `*Query`/`*SQL` export under ch/queries must be either fixtured in
// benchmark/builders.ts or explicitly exempted below. Adding a builder
// without either fails here — the same playbook as `uncoveredPipes`, extended
// to the ~125 builders reached only through direct compiledQuery call sites.

const QUERY_MODULES: Record<string, Record<string, unknown>> = {
	activity: activityQueries,
	"ai-evaluations": aiEvaluationQueries,
	"alert-checks": alertCheckQueries,
	"audit-log": auditLogQueries,
	"audit-trail": auditTrailQueries,
	"cancellation-evidence": cancellationEvidenceQueries,
	"ci-runs": ciRunsQueries,
	anomaly: anomalyQueries,
	"attribute-keys": attributeKeyQueries,
	containers: containerQueries,
	errors: errorQueries,
	infra: infraQueries,
	"ingest-rule-preview": ingestRulePreviewQueries,
	liveness: livenessQueries,
	logs: logQueries,
	mcp: mcpQueries,
	metrics: metricQueries,
	profiles: profileQueries,
	promql: promqlQueries,
	"service-infra": serviceInfraQueries,
	"service-map-rollup": serviceMapRollupQueries,
	"service-map": serviceMapQueries,
	"service-endpoints": serviceEndpointQueries,
	"service-api": serviceApiQueries,
	"service-endpoint-details": serviceEndpointDetailQueries,
	"pr-review": prReviewQueries,
	"service-operations": serviceOperationQueries,
	services: serviceQueries,
	slos: sloQueries,
	"signal-presence": signalPresenceQueries,
	"source-usage": sourceUsageQueries,
	"aws-ingest": awsIngestQueries,
	"deployment-traffic": deploymentTrafficQueries,
	releases: releaseQueries,
	cost: costQueries,
	"search-console": searchConsoleQueries,
	"session-events": sessionEventQueries,
	"session-replays": sessionReplayQueries,
	"top-operations": topOperationQueries,
	"web-analytics": webAnalyticsQueries,
	"web-analytics-ai": webAnalyticsAiQueries,
	"security-telemetry": securityTelemetryQueries,
	"cloud-resources": cloudResourceQueries,
	"user-activity": userActivityQueries,
	"person-properties": personPropertiesQueries,
	"product-events": productEventQueries,
	"product-events-paths": productEventPathQueries,
	"product-events-retention": productEventRetentionQueries,
	"product-events-cohort": productEventCohortQueries,
	"product-events-explore": productEventExploreQueries,
	"trace-genai": traceGenAiQueries,
	traces: traceQueries,
	uptime: uptimeQueries,
	users: userQueries,
	"user-analytics": userAnalyticsQueries,
} satisfies Record<string, Record<string, unknown>>

/**
 * Builders not in the fixture set. TWO reasons only, and each group says which:
 * `pipe` = reached through the pipe registry / QuerySpec lowering, so those
 * fixtures already sweep it; `helper` = composed into another fixtured builder,
 * never compiled standalone. A new builder gets a fixture, not an exemption.
 */
const EXEMPT_BUILDERS: ReadonlySet<string> = new Set([
	// pipe: swept via pipeFixtures / querySpecFixtures (pipe-dispatch.ts, runtime lowering)
	"attribute-keys/attributeKeysQuery",
	"attribute-keys/spanAttributeValuesQuery",
	"attribute-keys/logAttributeValuesQuery",
	"attribute-keys/metricScopedAttributeKeysQuery",
	"attribute-keys/metricScopedAttributeValuesQuery",
	"attribute-keys/metricInstrumentationScopesQuery",
	"attribute-keys/metricAttributeValuesQuery",
	"errors/errorsByTypeQuery",
	"errors/errorsTimeseriesQuery",
	"errors/spanHierarchyQuery",
	"errors/errorsFacetsQuery",
	"errors/errorsSummaryQuery",
	"errors/errorDetailTracesQuery",
	"logs/logsTimeseriesQuery",
	"logs/logsBreakdownQuery",
	"logs/logsCountQuery",
	"logs/logsListQuery",
	"logs/errorRateByServiceQuery",
	"logs/logsFacetsQuery",
	"metrics/metricsTimeseriesQuery",
	"metrics/metricsTimeseriesRateQuery",
	"metrics/metricsSparklinesQuery",
	"metrics/metricsBreakdownQuery",
	"metrics/listMetricsQuery",
	"metrics/metricsSummaryQuery",
	"services/serviceOverviewQuery",
	"services/serviceReleasesTimelineQuery",
	"services/serviceApdexTimeseriesQuery",
	"services/serviceUsageQuery",
	"services/servicesFacetsQuery",
	"top-operations/topOperationsQuery",
	"top-operations/topOperationsRollupQuery",
	"traces/tracesTimeseriesQuery",
	"traces/tracesBreakdownQuery",
	"traces/tracesListQuery",
	"traces/slowTracesQuery",
	"traces/spanSearchQuery",
	"traces/tracesRootListQuery",

	// helper: composed into sessionReplaysListQuery, never compiled standalone
	"session-events/sessionEventMatchQuery",
	"session-events/sessionActivityAggregateQuery",
])

describe("builder coverage", () => {
	const fixtured = new Set(Arr.map(builderFixtures, (fixture) => `${fixture.module}/${fixture.name}`))

	// Compiles every fixture of every builder, ~1s locally; shared CI runners are several times slower.
	it("compiles every builder fixture into the catalog", { timeout: 20_000 }, () => {
		const entries = collectBuilderCatalog()
		expect(entries.length).toBe(builderFixtures.length)
		// The compiler derives scope from the OrgId predicates on every tenanted
		// source, so a fixture whose builder drops one fails here by name.
		for (const entry of entries) {
			const expected = CROSS_ORG_BUILDERS.has(entry.name) ? "cross-tenant" : "single-tenant"
			expect(entry.compiled?.tenantScope, `${entry.id} tenant scope`).toBe(expected)
		}
	})

	it("declares fixtures whose module/name actually exists", () => {
		const unresolved = Arr.map(
			Arr.filter(
				builderFixtures,
				(fixture) => !(QUERY_MODULES[fixture.module]?.[fixture.name] instanceof Function),
			),
			(fixture) => `${fixture.module}.${fixture.name}`,
		)
		expect(unresolved).toEqual([])
	})

	it("covers or exempts every exported builder", () => {
		const missing: Array<string> = []
		for (const [moduleName, module] of Rec.toEntries(QUERY_MODULES)) {
			for (const [exportName, value] of Rec.toEntries(module)) {
				if (typeof value !== "function") continue
				if (!/(Query|SQL)$/.test(exportName)) continue
				const key = `${moduleName}/${exportName}`
				if (!fixtured.has(key) && !EXEMPT_BUILDERS.has(key)) missing.push(key)
			}
		}
		expect(missing, `builders with no fixture and no exemption:\n${Arr.join(missing, "\n")}`).toEqual([])
	})

	it("lists every query module exported from the ch barrel in QUERY_MODULES", () => {
		const dslExports: ReadonlySet<string> = new Set(Rec.keys(EffectOrmClickhouse))
		const facadeHelpers: ReadonlySet<string> = new Set(["compilePipeQuery", "rawCompiledQuery"])
		const coveredExports = new Set<string>()
		for (const module of Rec.values(QUERY_MODULES)) {
			for (const [exportName, value] of Rec.toEntries(module)) {
				if (typeof value === "function" && /(Query|SQL)$/.test(exportName)) {
					coveredExports.add(exportName)
				}
			}
		}
		const unlisted: Array<string> = []
		for (const [exportName, value] of Rec.toEntries(CH)) {
			if (typeof value !== "function") continue
			if (!/(Query|SQL)$/.test(exportName)) continue
			if (dslExports.has(exportName) || facadeHelpers.has(exportName)) continue
			if (!coveredExports.has(exportName)) unlisted.push(exportName)
		}
		expect(
			unlisted,
			`CH barrel exports missing from QUERY_MODULES:\n${Arr.join(unlisted, "\n")}`,
		).toEqual([])
	})

	it("keeps the exemption list free of stale entries", () => {
		for (const key of EXEMPT_BUILDERS) {
			const [moduleName, exportName] = Str.split("/")(key) as [string, string]
			expect(
				Predicate.isFunction(QUERY_MODULES[moduleName]?.[exportName]),
				`${key} is exempt but no longer exported`,
			).toBe(true)
			expect(fixtured.has(key), `${key} is exempt AND fixtured — drop the exemption`).toBe(false)
		}
	})
})

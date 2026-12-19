import { describe, expect, it } from "vitest"
import { Effect, Schema, Array as Arr, String as Str } from "effect"
import { OrgId } from "@maple/domain/http"
import { formatWarehouseDateTime } from "@maple/query-engine"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend/services/auth/system-tenant"
import {
	holdCeilingMs,
	LIVENESS_MIN_VOLUME_RATIO,
	pickOrgBaseline,
	pickServiceBaseline,
	probeLiveness,
	verdictForOrgTotals,
	verdictForServiceTotals,
	type LivenessWarehouse,
	type ServiceWindowPair,
} from "./telemetry-liveness"
import { resolveStubCompiled } from "./alerts-warehouse-test-support"

/** Even sampling: raw and corrected move together. */
const totals = (spanCount: number, estimatedSpanCount = spanCount) => ({
	spanCount,
	estimatedSpanCount,
})

const pair = (
	observed: ReturnType<typeof totals> | null,
	baseline: ReturnType<typeof totals> | null,
): ServiceWindowPair => [observed, baseline]

it("verdictForServiceTotals", () => {
	{
		// passes a service whose traffic held steady
		const v = verdictForServiceTotals([pair(totals(1000), totals(1000))])
		expect.soft(v.dataFlowing).toBe(true)
		expect.soft(v.reason).toBe("ok")
		expect.soft(v.ratio).toBe(1)
	}
	{
		// vetoes when a service that had traffic goes completely dark
		// The ingest-outage case: the alert looks healthy because nothing arrived.
		const v = verdictForServiceTotals([pair(totals(0), totals(5000))])
		expect.soft(v.dataFlowing).toBe(false)
		expect.soft(v.reason).toBe("no_data")
	}
	{
		// vetoes on one dark service even when the others carry the totals
		const v = verdictForServiceTotals([
			pair(totals(10_000), totals(10_000)),
			pair(totals(0), totals(200)),
		])
		expect.soft(v.dataFlowing).toBe(false)
		expect.soft(v.reason).toBe("no_data")
	}
	{
		// vetoes when volume survives but collapses below the floor
		const v = verdictForServiceTotals([pair(totals(100), totals(1000))])
		expect.soft(v.dataFlowing).toBe(false)
		expect.soft(v.reason).toBe("volume_collapsed")
		expect.soft(v.ratio).toBeLessThan(LIVENESS_MIN_VOLUME_RATIO)
	}
	{
		// allows a dip that stays above the floor
		const v = verdictForServiceTotals([pair(totals(800), totals(1000))])
		expect.soft(v.dataFlowing).toBe(true)
		expect.soft(v.reason).toBe("ok")
	}
	{
		// calls a sampler change a sampling change, not a recovery
		// Raw spans collapse 10x while the sample-corrected count holds: the
		// sampler was turned down, the traffic never moved.
		const v = verdictForServiceTotals([pair(totals(100, 1000), totals(1000, 1000))])
		expect.soft(v.dataFlowing).toBe(false)
		expect.soft(v.reason).toBe("sampling_changed")
	}
	{
		// treats a service with no baseline traffic as unprovable, not dark
		// A rule on a service that was already silent must not be permanently
		// ineligible for resolution — there is no gap to detect.
		const v = verdictForServiceTotals([pair(totals(0), totals(0))])
		expect.soft(v.dataFlowing).toBe(true)
		expect.soft(v.reason).toBe("no_baseline")
		expect.soft(v.ratio).toBeNull()
	}
	{
		// fails closed when the observed probe errored
		const v = verdictForServiceTotals([pair(null, totals(1000))])
		expect.soft(v.dataFlowing).toBe(false)
		expect.soft(v.reason).toBe("probe_failed")
	}
	{
		// fails closed when the BASELINE probe errored
		// The dangerous one: a failed baseline must not read as "never had
		// traffic", which would wave the resolve through.
		const v = verdictForServiceTotals([pair(totals(0), null)])
		expect.soft(v.dataFlowing).toBe(false)
		expect.soft(v.reason).toBe("probe_failed")
	}
	{
		// fails closed if any service in the set errored
		const v = verdictForServiceTotals([pair(totals(1000), totals(1000)), pair(null, null)])
		expect.soft(v.dataFlowing).toBe(false)
		expect.soft(v.reason).toBe("probe_failed")
	}

	// treats an empty service list as unprovable
	expect.soft(verdictForServiceTotals([]).reason).toBe("no_baseline")
})

it("verdictForOrgTotals", () => {
	{
		// passes an org still emitting at baseline volume
		const v = verdictForOrgTotals(5000, 5000)
		expect.soft(v.dataFlowing).toBe(true)
		expect.soft(v.reason).toBe("ok")
	}
	{
		// vetoes an org that went entirely dark
		const v = verdictForOrgTotals(0, 5000)
		expect.soft(v.dataFlowing).toBe(false)
		expect.soft(v.reason).toBe("no_data")
	}
	{
		// vetoes an org whose volume collapsed below the floor
		const v = verdictForOrgTotals(100, 5000)
		expect.soft(v.dataFlowing).toBe(false)
		expect.soft(v.reason).toBe("volume_collapsed")
	}

	// fails closed on a probe error from either window
	expect.soft(verdictForOrgTotals(null, 5000).reason).toBe("probe_failed")
	expect.soft(verdictForOrgTotals(5000, null).reason).toBe("probe_failed")

	{
		// treats a never-active org as unprovable
		const v = verdictForOrgTotals(0, 0)
		expect.soft(v.dataFlowing).toBe(true)
		expect.soft(v.reason).toBe("no_baseline")
	}
})

it("baseline selection", () => {
	// prefers yesterday's window when it carried traffic
	expect.soft(pickServiceBaseline(totals(1000), totals(60))).toEqual(totals(60))
	expect.soft(pickOrgBaseline(1000, 60)).toBe(60)

	// falls back to the onset window for a service with no prior day
	expect.soft(pickServiceBaseline(totals(1000), totals(0))).toEqual(totals(1000))
	expect.soft(pickServiceBaseline(totals(1000), null)).toEqual(totals(1000))
	expect.soft(pickOrgBaseline(1000, 0)).toBe(1000)
	expect.soft(pickOrgBaseline(1000, null)).toBe(1000)

	// keeps an onset probe failure a failure even when yesterday is absent
	// The fallback covers absence, not errors: a null onset with no prior
	// day must still read as probe_failed downstream.
	expect.soft(pickServiceBaseline(null, null)).toBe(null)
	expect.soft(pickOrgBaseline(null, 0)).toBe(null)
})

it("holdCeilingMs", () => {
	// bounds a diurnal collapse at a few windows, never under half an hour
	expect.soft(holdCeilingMs("volume_collapsed", 5)).toBe(30 * 60_000)
	expect.soft(holdCeilingMs("volume_collapsed", 15)).toBe(45 * 60_000)

	// holds the outage signatures for hours, not forever
	expect.soft(holdCeilingMs("no_data", 5)).toBe(6 * 60 * 60_000)
	expect.soft(holdCeilingMs("sampling_changed", 5)).toBe(6 * 60 * 60_000)

	// never resolves on the clock when the probe itself failed
	expect.soft(holdCeilingMs("probe_failed", 5)).toBe(null)
})

describe("probeLiveness prior-day baseline", () => {
	it("reads an evening dip against yesterday evening, not the peak the incident opened at", async () => {
		const tenant = systemTenant(
			Schema.decodeSync(OrgId)("org_liveness_prior_day"),
			ALERTING_SYSTEM_USER_ID,
		)
		const windowStartMs = Date.parse("2026-06-02T01:10:00.000Z")
		const windowEndMs = Date.parse("2026-06-02T01:15:00.000Z")
		const baselineStartMs = Date.parse("2026-06-01T17:55:00.000Z")
		const baselineEndMs = Date.parse("2026-06-01T18:00:00.000Z")
		const priorDayBaselineStartMs = Date.parse("2026-06-01T01:10:00.000Z")
		const priorDayBaselineEndMs = Date.parse("2026-06-01T01:15:00.000Z")

		const row = (spanCount: number) => ({
			minutesWithData: spanCount > 0 ? 5 : 0,
			spanCount,
			estimatedSpanCount: spanCount,
			errorCount: 0,
			estimatedErrorCount: 0,
			lastSeen: "2026-06-02 01:14:00",
		})

		const warehouse: LivenessWarehouse = {
			warmRoute: () => Effect.void,
			compiledQuery: () => Effect.die("org pulse must not run for a service-scoped probe"),
			compiledQueryFirst: (_tenant, compiled) =>
				Effect.gen(function* () {
					const query = resolveStubCompiled(compiled)
					// Peak at onset, a quiet night now, and the same quiet night yesterday.
					const spanCount = Str.includes(formatWarehouseDateTime(baselineStartMs))(query.sql)
						? 172
						: Str.includes(formatWarehouseDateTime(priorDayBaselineStartMs))(query.sql)
							? 22
							: 19
					return yield* query.decodeFirstRow([row(spanCount)]).pipe(Effect.orDie)
				}),
		}

		const verdict = await Effect.runPromise(
			probeLiveness({
				warehouse,
				tenant,
				serviceNames: ["innuvia-api"],
				environments: [],
				windowStartMs,
				windowEndMs,
				baselineStartMs,
				baselineEndMs,
				priorDayBaselineStartMs,
				priorDayBaselineEndMs,
			}),
		)

		expect(verdict.dataFlowing).toBe(true)
		expect(verdict.reason).toBe("ok")
		expect(verdict.baselineCount).toBe(22)
	})
})

describe("probeLiveness environment scoping", () => {
	// The probe must query the alert's own environments: without the scope,
	// staging traffic for the same service satisfies liveness while production
	// is dark — exactly the outage the probe exists to veto.
	it("vetoes when the rule's environment went dark even though the service is loud elsewhere", async () => {
		const tenant = systemTenant(Schema.decodeSync(OrgId)("org_liveness_env"), ALERTING_SYSTEM_USER_ID)
		const windowStartMs = Date.parse("2026-06-02T00:10:00.000Z")
		const windowEndMs = Date.parse("2026-06-02T00:15:00.000Z")
		const baselineStartMs = Date.parse("2026-06-01T23:55:00.000Z")
		const baselineEndMs = Date.parse("2026-06-02T00:00:00.000Z")
		const observedSql: string[] = []

		const row = (spanCount: number) => ({
			minutesWithData: spanCount > 0 ? 5 : 0,
			spanCount,
			estimatedSpanCount: spanCount,
			errorCount: 0,
			estimatedErrorCount: 0,
			lastSeen: "2026-06-02 00:14:00",
		})

		const warehouse: LivenessWarehouse = {
			warmRoute: () => Effect.void,
			compiledQuery: () => Effect.die("org pulse must not run for a service-scoped probe"),
			compiledQueryFirst: (_tenant, compiled) =>
				Effect.gen(function* () {
					const query = resolveStubCompiled(compiled)
					observedSql.push(query.sql)
					const isBaseline = Str.includes(formatWarehouseDateTime(baselineStartMs))(query.sql)
					const productionScoped = Str.includes("DeploymentEnv = 'production'")(query.sql)
					// Production went dark in the verification window; staging keeps
					// the UNSCOPED totals healthy in both windows.
					const spanCount = productionScoped ? (isBaseline ? 1000 : 0) : isBaseline ? 2000 : 1800
					return yield* query.decodeFirstRow([row(spanCount)]).pipe(Effect.orDie)
				}),
		}

		const verdict = await Effect.runPromise(
			probeLiveness({
				warehouse,
				tenant,
				serviceNames: ["checkout"],
				environments: ["production"],
				windowStartMs,
				windowEndMs,
				baselineStartMs,
				baselineEndMs,
			}),
		)

		expect(Arr.some(observedSql, (sql) => Str.includes("DeploymentEnv = 'production'")(sql))).toBe(true)
		expect(verdict.dataFlowing).toBe(false)
		expect(verdict.reason).toBe("no_data")
	})
})

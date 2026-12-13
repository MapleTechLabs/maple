import { abs } from "@maple/math"
import { Number as Num, Effect, Option, Array as Arr } from "effect"
import * as CH from "@maple/query-engine/ch"
import type { WarehouseQueryServiceApi } from "@maple/backend/services/warehouse/WarehouseQueryService"

import { formatWarehouseDateTime } from "@maple/query-engine"
import type { TenantContext } from "@maple/domain/http"
/**
 * "Is this signal quiet because it recovered, or because we stopped receiving
 * data?"
 *
 * Every path that reads an absent symptom as health has to answer that first.
 * An ingest outage, a sampling change, a renamed service, or an org hitting its
 * billing limit (the gateway 402s and drops the spans) are all indistinguishable
 * from a fixed incident if you only look at the alerting signal itself.
 *
 * The probe compares a verification window against a baseline window ending at
 * incident onset, so it answers "did the traffic that produced this incident go
 * away?" rather than "is there traffic right now" — a service that was always
 * quiet must not be permanently ineligible for resolution.
 *
 * Fail-closed: a probe that errors returns `dataFlowing: false`. Not resolving
 * is recoverable on the next tick; resolving a live incident is not.
 *
 * The verdict maths is pure and lives at the bottom of this file (mirroring the
 * split in @maple/alerting-core/hysteresis) so the interesting decisions are
 * testable without standing up a warehouse.
 */

/** Fraction of baseline volume the verification window must retain. */
export const LIVENESS_MIN_VOLUME_RATIO = 0.5

/**
 * Max divergence between the raw and sample-corrected volume ratios before we
 * call it a sampling change rather than a traffic change. Raw counts collapsing
 * while corrected counts hold steady is the signature of a sampler being turned
 * down, and it must not read as recovery.
 */
export const LIVENESS_MAX_SAMPLING_DELTA = 0.2

export type LivenessReason =
	| "ok"
	/** A service that carried baseline traffic is now emitting nothing. */
	| "no_data"
	/** Volume survived but collapsed below the retention floor. */
	| "volume_collapsed"
	/** Raw and sample-corrected ratios diverged — the sampler changed, not the traffic. */
	| "sampling_changed"
	/** The probe itself failed. Fail-closed. */
	| "probe_failed"
	/** No baseline traffic to compare against; nothing provable either way. */
	| "no_baseline"

export interface LivenessVerdict {
	readonly dataFlowing: boolean
	readonly reason: LivenessReason
	readonly observedCount: number
	readonly baselineCount: number
	/** observed / baseline on sample-corrected counts; null when there is no baseline. */
	readonly ratio: number | null
	/** |rawRatio - correctedRatio|; null when either is unavailable. */
	readonly samplingDelta: number | null
}

export interface ServiceWindowTotals {
	readonly spanCount: number
	readonly estimatedSpanCount: number
}

/** Observed and baseline totals for one service. `null` means the probe failed. */
export type ServiceWindowPair = readonly [
	observed: ServiceWindowTotals | null,
	baseline: ServiceWindowTotals | null,
]

/**
 * The slice of the warehouse this probe needs. Narrow on purpose: it keeps the
 * dependency legible, and it keeps `WarehouseQueryService` out of the R channel
 * of callers that already resolved the service inside their own closure.
 */
export type LivenessWarehouse = Pick<
	WarehouseQueryServiceApi,
	"compiledQuery" | "compiledQueryFirst" | "warmRoute"
>

export interface LivenessProbeInput {
	readonly warehouse: LivenessWarehouse
	readonly tenant: TenantContext
	/** Services the subject is scoped to. Empty probes the org as a whole. */
	readonly serviceNames: ReadonlyArray<string>
	/**
	 * Deployment environments the alert is scoped to. Empty means unscoped.
	 * Only honoured on the per-service path: without it, staging traffic for
	 * the same service satisfies the probe while production is dark — exactly
	 * the gap the probe exists to veto.
	 */
	readonly environments: ReadonlyArray<string>
	/** The quiet window being interpreted as recovery. */
	readonly windowStartMs: number
	readonly windowEndMs: number
	/** Same-length window ending at incident onset. */
	readonly baselineStartMs: number
	readonly baselineEndMs: number
	/**
	 * A same-length window one day before the quiet window, preferred over the
	 * onset baseline whenever it carried traffic. Incidents disproportionately
	 * open at peak — that is when error rates spike — so a baseline anchored at
	 * onset reads every evening as an outage. Yesterday's same window is the
	 * shape the traffic normally has at this hour; onset is only the fallback
	 * for a service too young to have one.
	 */
	readonly priorDayBaselineStartMs?: number
	readonly priorDayBaselineEndMs?: number
}

const EMPTY_TOTALS: ServiceWindowTotals = { spanCount: 0, estimatedSpanCount: 0 }

/**
 * `null` means the probe itself failed, and it must stay distinguishable from a
 * genuine zero: collapsing the two would let a warehouse hiccup on the BASELINE
 * window read as "this service never had traffic", which is a fail-open path
 * straight to resolving a live incident.
 */
const probeServiceWindow = (
	warehouse: LivenessWarehouse,
	tenant: TenantContext,
	serviceName: string,
	deploymentEnv: string | null,
	startMs: number,
	endMs: number,
): Effect.Effect<ServiceWindowTotals | null> =>
	Effect.gen(function* () {
		const scopedEnv = Option.fromNullOr(deploymentEnv)
		const compiled = CH.compile(
			CH.serviceLivenessQuery(Option.isSome(scopedEnv) ? { scopeToEnvironment: true } : {}),
			{
				orgId: tenant.orgId,
				serviceName,
				...Option.match(scopedEnv, {
					onNone: () => ({}),
					onSome: (deploymentEnv) => ({ deploymentEnv }),
				}),
				startTime: formatWarehouseDateTime(startMs),
				endTime: formatWarehouseDateTime(endMs),
			},
		)
		const row = yield* warehouse.compiledQueryFirst(tenant, compiled, {
			profile: "list",
			context: "telemetryLiveness",
		})
		if (Option.isNone(row)) return EMPTY_TOTALS
		return {
			spanCount: row.value.spanCount,
			estimatedSpanCount: row.value.estimatedSpanCount,
		}
	}).pipe(Effect.orElseSucceed(() => null))

/** `null` on probe failure, for the same reason as `probeServiceWindow`. */
const probeOrgWindow = (
	warehouse: LivenessWarehouse,
	tenant: TenantContext,
	startMs: number,
	endMs: number,
): Effect.Effect<number | null> =>
	Effect.gen(function* () {
		const compiled = CH.compileUnion(CH.orgTelemetryPulseQuery(), {
			orgId: tenant.orgId,
			startTime: formatWarehouseDateTime(startMs),
			endTime: formatWarehouseDateTime(endMs),
		})
		const rows = yield* warehouse.compiledQuery(tenant, compiled, {
			profile: "list",
			context: "telemetryLivenessPulse",
		})
		return Arr.reduce(rows, 0, (total, row) => Num.sum(total, row.count))
	}).pipe(Effect.orElseSucceed(() => null))

/**
 * Prove telemetry is still flowing for a subject before its silence is allowed
 * to mean anything. Never fails — an unprovable probe is a veto, not an error.
 */
export const probeLiveness: (input: LivenessProbeInput) => Effect.Effect<LivenessVerdict> = Effect.fn(
	"TelemetryLiveness.probeLiveness",
)(function* (input) {
	const { warehouse, tenant, serviceNames } = input
	const { windowStartMs, windowEndMs, baselineStartMs, baselineEndMs } = input

	// Both branches fan out (the service branch to 4×2 concurrent probes), so warm
	// the route once up front rather than letting the first wave race for it.
	// `warmRoute` never fails, which keeps this probe's `never` error channel.
	yield* warehouse.warmRoute(tenant)

	const priorDay =
		input.priorDayBaselineStartMs !== undefined && input.priorDayBaselineEndMs !== undefined
			? { startMs: input.priorDayBaselineStartMs, endMs: input.priorDayBaselineEndMs }
			: null

	const result =
		serviceNames.length === 0
			? verdictForOrgTotals(
					...(yield* Effect.all(
						[
							probeOrgWindow(warehouse, tenant, windowStartMs, windowEndMs),
							Effect.all(
								[
									probeOrgWindow(warehouse, tenant, baselineStartMs, baselineEndMs),
									priorDay === null
										? Effect.succeed(null)
										: probeOrgWindow(warehouse, tenant, priorDay.startMs, priorDay.endMs),
								],
								{ concurrency: 2 },
							).pipe(Effect.map(([onset, prior]) => pickOrgBaseline(onset, prior))),
						],
						{ concurrency: 2 },
					)),
				)
			: // One pair per (service, environment): `verdictForServiceTotals`
				// already vetoes when ANY baseline-active pair goes dark, so an
				// env-scoped rule cannot have a production gap papered over by
				// staging traffic on the same service.
				yield* Effect.forEach(
					Arr.flatMap(
						serviceNames,
						(
							serviceName,
						): ReadonlyArray<{
							readonly serviceName: string
							readonly deploymentEnv: string | null
						}> =>
							input.environments.length === 0
								? [{ serviceName, deploymentEnv: null }]
								: Arr.map(input.environments, (deploymentEnv) => ({
										serviceName,
										deploymentEnv,
									})),
					),
					({ serviceName, deploymentEnv }): Effect.Effect<ServiceWindowPair> =>
						Effect.all(
							[
								probeServiceWindow(
									warehouse,
									tenant,
									serviceName,
									deploymentEnv,
									windowStartMs,
									windowEndMs,
								),
								Effect.all(
									[
										probeServiceWindow(
											warehouse,
											tenant,
											serviceName,
											deploymentEnv,
											baselineStartMs,
											baselineEndMs,
										),
										priorDay === null
											? Effect.succeed(null)
											: probeServiceWindow(
													warehouse,
													tenant,
													serviceName,
													deploymentEnv,
													priorDay.startMs,
													priorDay.endMs,
												),
									],
									{ concurrency: 2 },
								).pipe(Effect.map(([onset, prior]) => pickServiceBaseline(onset, prior))),
							],
							{ concurrency: 2 },
						),
					{ concurrency: 4 },
				).pipe(Effect.map(verdictForServiceTotals))

	yield* Effect.annotateCurrentSpan({
		"maple.liveness.data_flowing": result.dataFlowing,
		"maple.liveness.reason": result.reason,
		"maple.liveness.observed_count": result.observedCount,
		"maple.liveness.baseline_count": result.baselineCount,
		...(result.ratio != null ? { "maple.liveness.volume_ratio": result.ratio } : undefined),
		...(result.samplingDelta != null
			? { "maple.liveness.sampling_delta": result.samplingDelta }
			: undefined),
	})

	return result
})

/**
 * Yesterday's window wins when it carried traffic; a service too young for a
 * prior day (or one that was dark then) falls back to the onset window. A
 * failed onset probe stays a failure — the fallback is for absence, not errors.
 */
export const pickServiceBaseline = (
	onset: ServiceWindowTotals | null,
	priorDay: ServiceWindowTotals | null,
): ServiceWindowTotals | null => (priorDay !== null && priorDay.estimatedSpanCount > 0 ? priorDay : onset)

export const pickOrgBaseline = (onset: number | null, priorDay: number | null): number | null =>
	priorDay !== null && priorDay > 0 ? priorDay : onset

/**
 * How long an incident may sit held on a given reason before the absence is
 * believed anyway and the incident resolves. `null` means no ceiling.
 *
 * `volume_collapsed` is the diurnal case — traffic thinned, the breach stopped
 * showing up — and a few windows of that is evidence enough. `no_data` and
 * `sampling_changed` are the outage signatures the hold exists for, so they
 * wait much longer but still not forever: an incident nobody can act on is
 * not made truer by staying open. `probe_failed` is our own warehouse failing
 * and carries no information about the customer's traffic, so it never
 * resolves on the clock; the next successful probe decides.
 */
export const holdCeilingMs = (reason: LivenessReason, windowMinutes: number): number | null => {
	switch (reason) {
		case "volume_collapsed":
			return Num.multiply(Num.ReducerMax.combine(Num.multiply(3, windowMinutes), 30), 60_000)
		case "no_data":
		case "sampling_changed":
			return Num.multiply(Num.multiply(6, 60), 60_000)
		case "probe_failed":
			return null
		case "ok":
		case "no_baseline":
			return 0
	}
}

const verdict = (
	dataFlowing: boolean,
	reason: LivenessReason,
	observedCount: number,
	baselineCount: number,
	ratio: number | null,
	samplingDelta: number | null,
): LivenessVerdict => ({ dataFlowing, reason, observedCount, baselineCount, ratio, samplingDelta })

/** Org-wide pulse verdict. `null` on either side means the probe failed. */
export const verdictForOrgTotals = (observed: number | null, baseline: number | null): LivenessVerdict => {
	if (observed === null || baseline === null) return verdict(false, "probe_failed", 0, 0, null, null)
	// Nothing to compare against: the org was already dark before the incident,
	// so this probe can neither confirm nor deny a gap.
	if (baseline === 0) return verdict(true, "no_baseline", observed, baseline, null, null)
	if (observed === 0) return verdict(false, "no_data", observed, baseline, 0, null)

	const ratio = Num.divideUnsafe(observed, baseline)
	if (ratio < LIVENESS_MIN_VOLUME_RATIO) {
		return verdict(false, "volume_collapsed", observed, baseline, ratio, null)
	}
	return verdict(true, "ok", observed, baseline, ratio, null)
}

/**
 * Per-service verdict. A single service going dark is a gap even when the other
 * services keep the totals healthy, so the per-service check runs before any
 * aggregation.
 */
export const verdictForServiceTotals = (perService: ReadonlyArray<ServiceWindowPair>): LivenessVerdict => {
	let observedRaw = 0
	let observedEst = 0
	let baselineRaw = 0
	let baselineEst = 0
	let wentDark = false

	for (const [observed, baseline] of perService) {
		if (observed === null || baseline === null) {
			return verdict(false, "probe_failed", 0, 0, null, null)
		}
		observedRaw = Num.sum(observedRaw, observed.spanCount)
		observedEst = Num.sum(observedEst, observed.estimatedSpanCount)
		baselineRaw = Num.sum(baselineRaw, baseline.spanCount)
		baselineEst = Num.sum(baselineEst, baseline.estimatedSpanCount)
		if (baseline.estimatedSpanCount > 0 && observed.estimatedSpanCount === 0) wentDark = true
	}

	if (baselineEst === 0) return verdict(true, "no_baseline", observedEst, baselineEst, null, null)
	if (wentDark) {
		return verdict(
			false,
			"no_data",
			observedEst,
			baselineEst,
			Num.divideUnsafe(observedEst, baselineEst),
			null,
		)
	}

	const ratio = Num.divideUnsafe(observedEst, baselineEst)
	const rawRatio = baselineRaw === 0 ? null : Num.divideUnsafe(observedRaw, baselineRaw)
	const samplingDelta = rawRatio === null ? null : abs(Num.subtract(rawRatio, ratio))

	// Checked before the volume floor: a sampler turned down looks exactly like a
	// traffic drop on raw counts, and the more specific diagnosis is the useful one.
	if (samplingDelta !== null && samplingDelta > LIVENESS_MAX_SAMPLING_DELTA) {
		return verdict(false, "sampling_changed", observedEst, baselineEst, ratio, samplingDelta)
	}
	if (ratio < LIVENESS_MIN_VOLUME_RATIO) {
		return verdict(false, "volume_collapsed", observedEst, baselineEst, ratio, samplingDelta)
	}
	return verdict(true, "ok", observedEst, baselineEst, ratio, samplingDelta)
}

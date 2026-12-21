import * as Num from "effect/Number"
import * as DateTime from "effect/DateTime"
import type { AnomalyIncidentDocument, AnomalyResolveReason, AnomalySignalType } from "@maple/domain/http"
import { countLabel, formatErrorRate } from "@maple/ui/lib/format"
import { parseEpochMs } from "../lib/parse-epoch-ms"

// Anomaly labels and figures: signal names, staleness, the signal value and its deviation.

export const SIGNAL_LABEL: Record<AnomalySignalType, string> = {
	error_rate: "Error rate",
	latency_p95: "p95 latency",
	throughput: "Throughput",
	error_spike: "Error frequency increase",
	log_volume: "Log volume",
} satisfies Record<AnomalySignalType, string>

export const ANOMALY_STALE_AFTER_MS = Num.multiply(Num.multiply(60, 60), 1000)

export function isStaleOpenIncident(
	incident: {
		readonly status: AnomalyIncidentDocument["status"]
		readonly lastTriggeredAt: string
	},
	nowMs = DateTime.nowUnsafe().epochMilliseconds,
): boolean {
	if (incident.status !== "open") return false
	const lastTriggeredMs = parseEpochMs(incident.lastTriggeredAt)
	return !Number.isFinite(lastTriggeredMs) || Num.subtract(nowMs, lastTriggeredMs) > ANOMALY_STALE_AFTER_MS
}

/**
 * Fingerprint-frequency regressions remain useful investigation events, but
 * they are not service-health signals. Error-rate incidents own that meaning.
 */
export function anomalyAffectsServiceHealth(
	incident: {
		readonly status: AnomalyIncidentDocument["status"]
		readonly signalType: AnomalyIncidentDocument["signalType"]
		readonly lastTriggeredAt: string
	},
	nowMs = DateTime.nowUnsafe().epochMilliseconds,
): boolean {
	return (
		incident.status === "open" &&
		incident.signalType !== "error_spike" &&
		!isStaleOpenIncident(incident, nowMs)
	)
}

export function formatSignalValue(signalType: AnomalySignalType, value: number): string {
	switch (signalType) {
		case "error_rate":
			return formatErrorRate(value)
		case "latency_p95":
			return value >= 1000 ? `${Num.divideUnsafe(value, 1000).toFixed(2)}s` : `${value.toFixed(0)}ms`
		case "throughput":
		case "log_volume":
			return `${value.toFixed(1)}/min`
		case "error_spike":
			return `${countLabel(Num.round(value, 0), "occurrence")} / 30m`
	}
}

export interface AnomalyDeviation {
	readonly kind: "sigma" | "ratio" | "percent" | "new"
	readonly sigma: number | null
	readonly ratio: number | null
	/** Canonical short label, e.g. "+3.2σ", "4.1× baseline", or "−83%". */
	readonly label: string
}

/**
 * Past this many sigmas a z-score stops communicating anything ("+99.4σ");
 * switch to a ratio, which still reads at any magnitude.
 */
const SIGMA_LABEL_LIMIT = 10
const RATIO_LABEL_CAP = 999

const ratioLabel = (ratio: number): string =>
	`${Num.ReducerMin.combine(ratio, RATIO_LABEL_CAP).toFixed(ratio >= 10 ? 0 : 1)}× baseline`

/**
 * One canonical deviation figure used by rows, hero, and sidebar so the
 * numbers never disagree between surfaces.
 */
export function deviation(
	incident: Pick<
		AnomalyIncidentDocument,
		"signalType" | "lastObservedValue" | "baselineMedian" | "baselineSigma"
	>,
): AnomalyDeviation {
	// Throughput drops read as a percent of baseline — the MAD-derived σ on
	// drop-clamped thresholds produces honest-but-meaningless figures ("−1.2σ"
	// for a full outage).
	if (incident.signalType === "throughput" && incident.baselineMedian > 0) {
		const ratio = Num.divideUnsafe(incident.lastObservedValue, incident.baselineMedian)
		const percent = Num.multiply(Num.decrement(ratio), 100)
		const sign = percent >= 0 ? "+" : "−"
		return { kind: "percent", sigma: null, ratio, label: `${sign}${Math.abs(percent).toFixed(0)}%` }
	}
	const delta = Num.subtract(incident.lastObservedValue, incident.baselineMedian)
	if (incident.baselineSigma > 0) {
		const sigma = Num.divideUnsafe(delta, incident.baselineSigma)
		if (Math.abs(sigma) > SIGMA_LABEL_LIMIT && incident.baselineMedian > 0) {
			const ratio = Num.divideUnsafe(incident.lastObservedValue, incident.baselineMedian)
			return { kind: "ratio", sigma, ratio, label: ratioLabel(ratio) }
		}
		const sign = sigma >= 0 ? "+" : "−"
		return { kind: "sigma", sigma, ratio: null, label: `${sign}${Math.abs(sigma).toFixed(1)}σ` }
	}
	if (incident.baselineMedian > 0) {
		const ratio = Num.divideUnsafe(incident.lastObservedValue, incident.baselineMedian)
		return { kind: "ratio", sigma: null, ratio, label: ratioLabel(ratio) }
	}
	return { kind: "new", sigma: null, ratio: null, label: "new signal" }
}

export const RESOLVE_REASON_LABEL: Record<AnomalyResolveReason, string> = {
	returned_to_baseline: "Returned to baseline",
	no_data: "No data",
	manual: "Resolved manually",
} satisfies Record<AnomalyResolveReason, string>

/** Pieces the SLO MCP tools share: rows, burn summaries, SLI parsing, lookup and errors. */
import { DateTime, Number as Num, Effect, Option, Order, Schema, Array as Arr, String as Str } from "effect"
import type { SloConfigRow, SloStatusRow } from "@maple/domain/mcp-outputs"
import { decodePublicId, PublicIdPrefixes } from "@maple/domain/http/v2"
import {
	SLO_LATENCY_THRESHOLDS_MS,
	SloLatencyThresholdMs,
	SloWindowDays,
	type OrgId,
} from "@maple/primitives"
import {
	SLO_BURN_TIERS,
	SLO_MIN_TIER_EVENTS,
	sloNameFromRuleName,
	tierFactor,
	tierState,
	windowLabel,
	type SloBurnWindow,
	type SloSli,
} from "@maple/domain/slo"
import type { SloNotFoundError, SloPersistenceError, SloValidationError } from "@maple/domain/http"
import { SlosService, type SloRecord, type SloStatus } from "@maple/backend/services/slos/SlosService"
import { McpInvalidInputError } from "../tools/types"
import { toMcpHttpError } from "./map-http-error"
import { doc, type NextCall } from "./tool-doc"

export const SLI_KINDS = ["availability", "latency"] as const

const LADDER = Arr.join(Arr.map(SLO_LATENCY_THRESHOLDS_MS, String), ", ")

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms))

export { windowLabel }

/** The alert tiers in one sentence, from the tier constants. */
export const BURN_TIER_TEXT = `Its burn-rate alert ${Arr.join(
	Arr.map(
		SLO_BURN_TIERS,
		(tier) =>
			`${tier.severity === "critical" ? "pages (critical)" : "opens a ticket (warning)"} when the ${windowLabel(tier.longWindowMinutes)} and ${windowLabel(tier.shortWindowMinutes)} windows both burn at ${tier.factor}x or more`,
	),
	", and ",
)}. A tier needs at least ${SLO_MIN_TIER_EVENTS} events in its long window, a low target fires at less (the factor is capped under the highest burn it can reach), and a spent error budget is a warning of its own.`

export const toSloConfigRow = (slo: SloRecord): typeof SloConfigRow.Type => ({
	id: slo.id,
	name: slo.name,
	description: slo.description,
	serviceName: slo.serviceName,
	environments: [...slo.environments],
	sliKind: slo.sli._tag,
	latencyThresholdMs: slo.sli._tag === "latency" ? slo.sli.thresholdMs : null,
	targetPercent: slo.targetPercent,
	windowDays: slo.windowDays,
	alerting: {
		enabled: slo.alerting.enabled,
		alertRuleId: slo.alertRuleId,
		criticalDestinationIds: [...slo.alerting.criticalDestinationIds],
		warningDestinationIds: [...slo.alerting.warningDestinationIds],
	},
	createdAt: iso(slo.createdAt),
	updatedAt: iso(slo.updatedAt),
})

/** The highest alert tier the windows breach, critical before warning. */
export const burningTier = (
	windows: ReadonlyArray<SloBurnWindow>,
	targetPercent: number,
): "critical" | "warning" | null =>
	Option.match(
		Arr.findFirst(SLO_BURN_TIERS, (tier) => tierState(tier, windows, targetPercent) === "breach"),
		{ onNone: () => null, onSome: (tier) => tier.severity },
	)

/** Whether a tier holds its state (no events in its short window, or too few to judge its burn). */
export const anyTierHolding = (windows: ReadonlyArray<SloBurnWindow>, targetPercent: number): boolean =>
	Arr.some(SLO_BURN_TIERS, (tier) => tierState(tier, windows, targetPercent) === "hold")

/** The fastest-burning window; the first one on a tie. */
export const worstWindow = (windows: ReadonlyArray<SloBurnWindow>): SloBurnWindow | undefined =>
	Arr.sort(windows, Order.flip(Order.mapInput(Order.Number, (window: SloBurnWindow) => window.burnRate)))[0]

export const toSloStatusRow = (status: SloStatus, targetPercent: number): typeof SloStatusRow.Type => ({
	asOf: iso(status.asOfMs),
	total: status.total,
	good: status.good,
	sli: status.sli,
	budgetRemaining: status.budgetRemaining,
	burnWindows: Arr.map(status.burnWindows, (window) => ({
		window: windowLabel(window.windowMinutes),
		windowMinutes: window.windowMinutes,
		total: window.total,
		good: window.good,
		burnRate: window.burnRate,
	})),
	tiers: Arr.map(SLO_BURN_TIERS, (tier) => {
		const state = tierState(tier, status.burnWindows, targetPercent)
		return {
			severity: tier.severity,
			// The burn this SLO's target makes the tier fire at, capped for a low target.
			factor: tierFactor(tier, targetPercent),
			longWindow: windowLabel(tier.longWindowMinutes),
			shortWindow: windowLabel(tier.shortWindowMinutes),
			breached: state === "breach",
			state,
		}
	}),
})

export const percent = (ratio: number | null, digits = 3): string =>
	ratio === null ? "-" : `${Number(Num.multiply(ratio, 100).toFixed(digits))}%`

export const burn = (rate: number | null): string => (rate === null ? "-" : `${rate.toFixed(2)}x`)

export const sliSummary = (row: typeof SloConfigRow.Type): string =>
	row.sliKind === "latency" ? `latency under ${row.latencyThresholdMs ?? "?"} ms` : "availability"

const invalid = (message: string, parameter: string) => new McpInvalidInputError({ message, parameter })

/** The SLI from flat tool parameters; `threshold_ms` only for latency, from the rollup ladder. */
export const buildSli = (
	kind: (typeof SLI_KINDS)[number],
	thresholdMs: number | undefined,
): Effect.Effect<SloSli, McpInvalidInputError> => {
	if (kind === "availability") {
		return thresholdMs === undefined
			? Effect.succeed({ _tag: "availability" })
			: Effect.fail(invalid("threshold_ms applies to a latency SLI, not availability.", "threshold_ms"))
	}
	if (thresholdMs === undefined) {
		return Effect.fail(invalid(`A latency SLI needs threshold_ms, one of ${LADDER}.`, "threshold_ms"))
	}
	return Schema.decodeUnknownEffect(SloLatencyThresholdMs)(thresholdMs).pipe(
		Effect.mapBoth({
			onSuccess: (ms): SloSli => ({ _tag: "latency", thresholdMs: ms }),
			onFailure: () =>
				invalid(
					`threshold_ms must be one of ${LADDER} (the latency buckets Maple counts spans in).`,
					"threshold_ms",
				),
		}),
	)
}

export const decodeWindowDays = (raw: number | undefined) =>
	raw === undefined
		? Effect.undefined
		: Schema.decodeUnknownEffect(SloWindowDays)(raw).pipe(
				Effect.mapError(() => invalid("window_days must be 7, 28 or 30.", "window_days")),
			)

type SloServiceError = SloNotFoundError | SloValidationError | SloPersistenceError

/** The service's failures as the model reads them: bad input to fix, or an outage. */
export const toMcpSloError = (tool: string) => (error: SloServiceError) => {
	switch (error._tag) {
		case "@maple/http/errors/SloValidationError":
			return new McpInvalidInputError({ message: error.message })
		case "@maple/http/errors/SloNotFoundError":
			return new McpInvalidInputError({
				message: "No such SLO. list_slos lists them.",
				parameter: "slo",
			})
		case "@maple/http/errors/SloPersistenceError":
			return toMcpHttpError(tool)(error)
	}
}

/** An SLO by its id, REST id (`slo_…`), its alert rule's id (`alrt_…`) or exact name. */
export const resolveSlo = Effect.fnUntraced(function* (tool: string, orgId: OrgId, ref: string) {
	const service = yield* SlosService
	const slos = yield* service.list(orgId).pipe(Effect.mapError(toMcpSloError(tool)))
	const trimmed = Str.trim(ref)
	const id = decodePublicId(PublicIdPrefixes.slo, trimmed) ?? trimmed
	const ruleId = decodePublicId(PublicIdPrefixes.alertRule, trimmed) ?? trimmed
	const found = Arr.findFirst(
		slos,
		(slo) => slo.id === id || slo.alertRuleId === ruleId || slo.name === trimmed,
	)
	if (Option.isNone(found)) {
		return yield* new McpInvalidInputError({
			message: `No SLO with the name or id "${ref}". list_slos lists them.`,
			parameter: "slo",
		})
	}
	return found.value
})

/**
 * For burn-rate incidents: the SLOs behind them (their rules are hidden from list_alert_rules),
 * keyed by the incident's rule id, which survives an SLO rename where its stored name does not.
 */
export const sloIncidentNext = (
	incidents: ReadonlyArray<{
		readonly signalType: string
		readonly ruleId: string
		readonly ruleName: string
	}>,
): ReadonlyArray<NextCall> => {
	const burning = Arr.dedupeWith(
		Arr.filter(incidents, (incident) => incident.signalType === "slo_burn_rate"),
		(a: { readonly ruleId: string }, b: { readonly ruleId: string }) => a.ruleId === b.ruleId,
	)
	return Arr.map(burning.slice(0, 3), (incident) => {
		const name = sloNameFromRuleName(incident.ruleName) ?? incident.ruleId
		return doc.next("inspect_slo", { slo: incident.ruleId }, `the burn windows of SLO "${name}"`)
	})
}

/** Every incident is a burn-rate one, so list_alert_rules (which hides their rules) cannot help. */
export const onlySloIncidents = (incidents: ReadonlyArray<{ readonly signalType: string }>): boolean =>
	incidents.length > 0 && Arr.every(incidents, (incident) => incident.signalType === "slo_burn_rate")

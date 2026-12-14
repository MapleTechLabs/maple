import { type V2PlanetScaleIntegration } from "@maple/domain/http/v2"
import { Number as Num, Effect, Schema, Array as Arr, String as Str } from "effect"
import { derivePlanetScaleSetup } from "../setup-steps"
import { IntegrationStatuses } from "../../../../../data/integration-statuses"

/** The `INTEGRATION_FEATURES.planetscale` switches, as the card edits them. */
export const PlanetscaleFeatureSwitches = Schema.Struct({
	metricsEnabled: Schema.Boolean,
	eventsEnabled: Schema.Boolean,
})

export type PlanetscaleFeatureSwitches = typeof PlanetscaleFeatureSwitches.Type

export const PlanetscaleFeatureFlag = Schema.Literals(["metricsEnabled", "eventsEnabled"])

/** The switches as saved; an older API that sends none has both on. */
export const savedPlanetscaleFeatures = (
	status: V2PlanetScaleIntegration | null,
): PlanetscaleFeatureSwitches => ({
	metricsEnabled: status?.metrics_enabled ?? true,
	eventsEnabled: status?.events_enabled ?? true,
})

/** Where branch metrics come from: the OAuth grant's metrics API, or a Prometheus service token. */
export const PlanetscaleMetricsMethod = Schema.Literals(["api", "service_token"])

export type PlanetscaleMetricsMethod = typeof PlanetscaleMetricsMethod.Type

/** The hub's status read for PlanetScale, shared with the sidebar. */
export const PLANETSCALE_STATUS_READ = {
	name: "LoadIntegrationsPlanetscaleStatus",
	read: (refresh: boolean) =>
		Effect.flatMap(IntegrationStatuses, (statuses) => statuses.planetscale({ refresh })),
}

/** The card stops watching for first metrics after this long and offers "Check again". */
export const WATCH_LIMIT_MS = Num.multiply(Num.multiply(30, 60), 1000)

/** Connected, nothing collected yet and the grant works: the card watches the status. */
export const isAwaitingFirstMetrics = (status: V2PlanetScaleIntegration | null, nowMs: number): boolean =>
	status !== null && status.connected && derivePlanetScaleSetup(status, nowMs).awaitingFirstScrape

/** Comma or newline separated globs, trimmed. */
export const parsePatternList = (value: string): ReadonlyArray<string> =>
	Arr.filter(
		Arr.map(Str.split(/[\n,]/)(value), (pattern) => Str.trim(pattern)),
		(pattern) => pattern.length > 0,
	)

// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The PlanetScale card's derived values and its live metrics row, as `view-planetscale-parts`. */
import type { Html } from "effect/ui/html"
import type { V2PlanetScaleDatabaseList, V2PlanetScaleIntegration } from "@maple/domain/http/v2"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { HStack } from "@maple/views/kit/Stack"
import { Strip } from "@maple/views/kit/Rule"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import { WATCH_LIMIT_MS } from "../../infra-integrations/model/planetscale/integration/planetscale"
import {
	type InventoryCounts,
	metricsAuthOf,
	metricsHealthState,
	metricsLastCollectedAt,
} from "../../infra-integrations/model/planetscale/setup-steps"
import { AppRoute, hrefOf } from "../../../route/index"
import { QuietLink } from "../../../kit/QuietLink"
import { RelativeTime } from "../../../kit/RelativeTime"
import type { PlanetscaleCardModel } from "./planetscale-model"

/** The inventory's databases and branches, once it has loaded. */
export const inventoryCountsOf = (inventory: V2PlanetScaleDatabaseList | null): InventoryCounts | null =>
	inventory === null
		? null
		: {
				databases: inventory.databases.length,
				branches: Arr.reduce(inventory.databases, 0, (sum, db) => Num.sum(sum, db.branches.length)),
			}

/** The inventory's distinct branch names. */
export const branchNamesOf = (inventory: V2PlanetScaleDatabaseList | null): ReadonlyArray<string> =>
	inventory === null
		? []
		: Arr.dedupe(Arr.flatMap(inventory.databases, (db) => Arr.map(db.branches, (branch) => branch.name)))

/** The first-metrics watch ran its 30 minutes. */
export const isWatchExpired = (model: PlanetscaleCardModel, nowMs: number): boolean =>
	model.watchStartedAt !== null && Num.subtract(nowMs, model.watchStartedAt) >= WATCH_LIMIT_MS

const HEADLINE = {
	degraded: "Metrics collection degraded",
	stalled: "Metrics collection stalled",
	waiting: "Waiting for first metrics",
	healthy: "Metrics",
} as const

/**
 * The live card's metrics row: where metrics come from, when they last landed, the excluded
 * branches and the databases link. The card shows it only once collection is healthy; every other
 * state shows Go live's checklist instead.
 */
export const MetricsHealth = <M>(
	h: Html.H<M>,
	options: Readonly<{ nowMs: number; timeZone: string; status: V2PlanetScaleIntegration }>,
) => {
	const { status, nowMs } = options
	const state = metricsHealthState(status, nowMs)
	if (state === "unconfigured") return h.text("")
	const viaApi = metricsAuthOf(status) === "api"
	const lastAt = metricsLastCollectedAt(status)
	const excluded = status.scrape_target?.exclude_branches ?? []
	return Strip(h, { kind: "block" }).children(
		HStack(h, { gap: "2", wrap: true, className: typographyClass({ size: "xs" }) }).children(
			StatusDot(h, { tone: state === "healthy" ? "ok" : state === "waiting" ? "neutral" : "warn" }),
			Typography(h, { tone: "foreground", weight: "medium" }).children(HEADLINE[state]),
			Typography(h, { tone: "muted" }).children(
				viaApi && "Polled from PlanetScale's metrics API every 5 minutes.",
				state === "waiting"
					? viaApi
						? " The first poll usually lands within 10 minutes."
						: "Branch metrics usually appear within a minute."
					: lastAt !== null && [
							viaApi && " ",
							RelativeTime(h, {
								value: lastAt,
								nowMs,
								timeZone: options.timeZone,
								prefix: state === "healthy" ? "Updated" : "Last data",
							}),
						],
				state === "healthy" && excluded.length > 0 && [" · excluding ", Arr.join(excluded, ", ")],
			),
			state === "healthy" &&
				QuietLink(h, hrefOf(AppRoute.InfraPlanetscale({ search: {} }))).children("View databases"),
			HStack(h, { gap: "2", className: "ml-auto" }),
		),
	)
}

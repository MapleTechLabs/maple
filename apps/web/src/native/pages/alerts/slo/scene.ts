// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The SLO page in an HtmlScene on fixture reads, for its scene tests. */
import type { V2Slo, V2SloHistory, V2SloStatus } from "@maple/domain/http/v2"
import type * as Policy from "@maple/domain/policy"
import type { AlertIncidentRow } from "@maple/web-data/collections/alerts"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Array as Arr, Effect } from "effect"
import {
	checkoutSlo,
	type SloScenario,
	sloHistory,
	sloStatus,
} from "../../../model/alerts/shared/slo-test-fixtures"
import { destinationRow, ORG } from "../../../model/kit/alert-test-rows"
import { ENTRY_MODEL, type SloModel } from "./def"
import { sloFixtureProps } from "./fixtures"
import { SloPageNoDeps } from "./SloPage"
import { ENGINEER, publicSloId } from "./states"
import { run, button, link } from "../../../testing/scene-helpers"

export const text = (value: string) => Locator.text(value)
export const callout = Locator.attr("data-slot", "alert")
export const region = (name: string) => HtmlLocator.role("region", { name })
export const inside = Locator.inside
export const alertingSwitch = Locator.inside(
	region("Alerting"),
	HtmlLocator.role("switch", { name: "Burn-rate alerting" }),
)

export type Given = Readonly<{
	slo?: V2Slo
	/** The status and history this scenario gives; or set them, or a failure, directly. */
	scenario?: SloScenario
	status?: V2SloStatus | LoadFailure | null
	history?: V2SloHistory | LoadFailure | null
	incidents?: ReadonlyArray<AlertIncidentRow> | "failed" | null
	grants?: ReadonlyArray<Policy.Permission>
	/** The URL's raw id, for one that is not an SLO's. */
	rawSloId?: string
	model?: Partial<SloModel>
}>

const isFailure = (value: V2SloStatus | V2SloHistory | LoadFailure): value is LoadFailure =>
	"recovery" in value

/** The page on a session holding `grants`, the SLO and its reads answered as `options` says. */
export const given = (options: Given = {}) =>
	Effect.gen(function* () {
		const slo = options.slo ?? checkoutSlo()
		const figures = { sloId: slo.id, targetPercent: slo.target_percent }
		const scenario = options.scenario ?? "healthy"
		const status = options.status === undefined ? sloStatus(scenario, figures) : options.status
		const history =
			options.history === undefined
				? sloHistory(scenario, { ...figures, days: slo.window_days })
				: options.history
		const s = yield* HtmlScene.make(
			SloPageNoDeps,
			sloFixtureProps(ORG, { rawSloId: options.rawSloId ?? publicSloId(slo) }),
		)
		const incidents = options.incidents === undefined ? [] : options.incidents
		const isIncidentsFailed = incidents === "failed"
		s.given(
			{ ...ENTRY_MODEL, nowMs: 0, isSnapshotRequested: isIncidentsFailed, ...options.model },
			{
				grants: options.grants ?? ENGINEER,
				slo,
				destinations: [destinationRow()],
				...(incidents === null
					? undefined
					: {
							incidents: isIncidentsFailed
								? { _tag: "Unavailable" as const }
								: { _tag: "Rows" as const, rows: incidents },
						}),
			},
		)
		if (status !== null && !isFailure(status)) s.loaded("status", status)
		if (history !== null && !isFailure(history)) s.loaded("history", history)
		if (isIncidentsFailed) {
			s.loadFailed("incidentsSnapshot", toLoadFailure(new Error("Live sync is unavailable.")))
			s.keepPending("destinationsSnapshot")
		}
		if (status !== null && isFailure(status)) s.loadFailed("status", status)
		if (history !== null && isFailure(history)) s.loadFailed("history", history)
		const pending = [
			"chartRuntime",
			"themeColors",
			...(status === null ? ["status" as const] : []),
			...(history === null ? ["history" as const] : []),
			...(incidents === null ? ["incidents" as const] : []),
		] as const
		Arr.forEach(pending, (name) => {
			s.keepPending(name)
		})
		return s
	})

export { run, button, link }

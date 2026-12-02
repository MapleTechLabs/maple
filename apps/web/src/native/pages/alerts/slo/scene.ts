// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The SLO page in an HtmlScene on fixture reads, for its scene tests. */
import type { V2Slo, V2SloHistory, V2SloStatus } from "@maple/domain/http/v2"
import type * as Policy from "@maple/domain/policy"
import type { AlertIncidentRow } from "@maple/web-data/collections/alerts"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Array as Arr, Effect, type Scope } from "effect"
import {
	checkoutSlo,
	type SloScenario,
	sloHistory,
	sloStatus,
} from "../../../../page/alerts/shared/slo-test-fixtures"
import { destinationRow, ORG } from "../../../../page/kit/alert-test-rows"
import { ENTRY_MODEL, type SloModel } from "./def"
import { sloFixtureProps } from "./fixtures"
import { SloPageNoDeps } from "./SloPage"
import { ENGINEER, publicSloId } from "./states"

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
export const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

export const text = (value: string) => Locator.text(value)
export const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
export const link = (name: string | RegExp) => HtmlLocator.role("link", { name })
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
		s.given(
			{ ...ENTRY_MODEL, nowMs: 0, ...options.model },
			{ grants: options.grants ?? ENGINEER, slo, destinations: [destinationRow()] },
		)
		if (status !== null && !isFailure(status)) s.loaded("status", status)
		if (history !== null && !isFailure(history)) s.loaded("history", history)
		if (incidents !== null)
			s.loaded(
				"incidents",
				incidents === "failed"
					? { _tag: "Unavailable" as const }
					: { _tag: "Rows" as const, rows: incidents },
			)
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

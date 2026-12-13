// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The fleet split by busiest resource (Effect UI), as `page/infra/hosts/list/view-band`, with
 * Saturated, Elevated and Stopped reporting as scope buttons.
 */
import * as Num from "effect/Number"
import type { Html } from "effect/ui/html"
import { TONE_FILL } from "@maple/ui/lib/tone"
import { countHostScopes, type HostScope } from "./derive"
import type { HostRow } from "../../../queries/infra"
import { FleetBand } from "../../../kit/InfraListParts"

export type HostSummaryBandOptions<M> = Readonly<{
	hosts: ReadonlyArray<HostRow>
	referenceTime: string
	activeScope: HostScope | undefined
	onScopeChange: (scope: HostScope | undefined) => M
	isWaiting?: boolean | undefined
	className?: string | undefined
}>

export const HostSummaryBand = <M>(h: Html.H<M>, options: HostSummaryBandOptions<M>) => {
	const counts = countHostScopes(options.hosts, options.referenceTime)
	const healthy = Num.ReducerMax.combine(
		Num.subtract(Num.subtract(counts.total, counts.saturated), counts.elevated),
		0,
	)
	return FleetBand(h, {
		total: counts.total,
		noun: "host",
		caption: "share of the fleet by its busiest of CPU, memory and disk",
		segments: [
			{ key: "healthy", count: healthy, className: TONE_FILL.ok },
			{ key: "elevated", count: counts.elevated, className: TONE_FILL.warn },
			{ key: "saturated", count: counts.saturated, className: TONE_FILL.crit },
		],
		cells: [
			{ scope: "saturated", label: "Saturated", hint: "≥90%", value: counts.saturated, tone: "crit" },
			{ scope: "elevated", label: "Elevated", hint: "≥60%", value: counts.elevated, tone: "warn" },
			{ scope: "stale", label: "Stopped reporting", hint: ">5m", value: counts.stale, tone: "neutral" },
		],
		activeScope: options.activeScope,
		onScopeChange: options.onScopeChange,
		isWaiting: options.isWaiting === true,
		className: options.className ?? "",
	})
}

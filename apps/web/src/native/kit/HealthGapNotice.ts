// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { type HealthGap, healthGapCopy } from "../../page/kit/health-gap-notice"

// The partial-health warning (Effect UI), as `page/kit/health-gap-notice`.

export type { HealthGap } from "../../page/kit/health-gap-notice"

/** Which of health's two inputs failed; `null` while both are known or loading. */
export const healthGapFrom = (isAlertsFailed: boolean, isAnomaliesFailed: boolean): HealthGap | null =>
	isAlertsFailed && isAnomaliesFailed
		? "both"
		: isAlertsFailed
			? "alerts"
			: isAnomaliesFailed
				? "anomalies"
				: null

/** The warning above a health summary computed without its alerts or anomalies. */
export const HealthGapNotice = <M>(h: Html.H<M>, gap: HealthGap, className?: string) =>
	Alert(h, { variant: "warn", size: "sm", role: "status", className }).children(
		AlertTitle(h).children(healthGapCopy(gap).title),
		AlertDescription(h).children(healthGapCopy(gap).description),
	)

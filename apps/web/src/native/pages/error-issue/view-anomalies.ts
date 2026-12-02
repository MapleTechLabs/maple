// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { AnomalyIncidentDocument } from "@maple/domain/http"
import { countLabel } from "@maple/ui/lib/format"
import { SEVERITY_TONE } from "@maple/views/lib/anomaly-display"
import { Array as Arr, Order, String as Str } from "effect"
import { AnomalyRow } from "../../kit/AnomalyRow"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { SectionHeading } from "../../kit/SectionHeading"
import { Badge } from "@maple/views/kit/Display"
import { DividedList } from "@maple/views/kit/Rule"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"

// The related anomalies section and the open anomaly badge.

/** Nothing at all (header included) when no detector incident points here. */
export const RelatedAnomaliesSection = <M>(
	h: Html.H<M>,
	incidents: ReadonlyArray<AnomalyIncidentDocument>,
	options: Readonly<{ nowMs: number; timeZone: string }>,
): ReadonlyArray<View.Content<M>> => {
	if (incidents.length === 0) return []
	const sorted = Arr.sort(
		incidents,
		Order.make<AnomalyIncidentDocument>((a, b) =>
			(a.status === "open") !== (b.status === "open")
				? a.status === "open"
					? -1
					: 1
				: Str.localeCompare(a.lastTriggeredAt)(b.lastTriggeredAt),
		),
	)
	return [
		VStack(h, { as: "section", className: "shrink-0 gap-3.5" })
			.attr("aria-labelledby", "related-anomalies-heading")
			.children(
				SectionHeading(h, {
					id: "related-anomalies-heading",
					title: "Related anomalies",
					hint: countLabel(sorted.length, "detector incident"),
				}),
				DividedList(h, { as: "div", className: "overflow-hidden border-border-subtle" }).children(
					Arr.map(sorted, (incident) =>
						AnomalyRow(h, {
							incident,
							nowMs: options.nowMs,
							timeZone: options.timeZone,
							variant: "compact",
						}),
					),
				),
			),
	]
}

/** "Anomaly open": critical when any open incident is. */
export const OpenAnomalyBadge = <M>(
	h: Html.H<M>,
	incidents: ReadonlyArray<AnomalyIncidentDocument>,
): ReadonlyArray<View.Content<M>> => {
	const open = Arr.filter(incidents, (incident) => incident.status === "open")
	if (open.length === 0) return []
	const tone =
		SEVERITY_TONE[Arr.some(open, (incident) => incident.severity === "critical") ? "critical" : "warning"]
	return [
		Badge(h, { variant: "outline", className: tone.badge }).children(
			HStack(h, { gap: "1.5", as: "span" }).children(StatusDot(h, { tone: tone.tone }), "Anomaly open"),
		),
	]
}

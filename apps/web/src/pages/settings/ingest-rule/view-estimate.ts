// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { V2IngestRulePreviewSignal } from "@maple/domain/http/v2"
import { formatNumber, formatStorageBytes } from "@maple/ui/lib/format"
import { Number as Num, Array as Arr } from "effect"
import { estimateParamsOf } from "./estimate"
import { IngestRuleMessage as Message, matchRead } from "./model"
import type { H, V } from "./view-form"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"

// The top of the preview panel: the draft counted over the last 24 hours of stored data.

const NOUNS = { logs: "logs", traces: "spans" } as const
const TOP_SERVICES = 3

const scannedLabel = (minutes: number) =>
	Num.remainder(minutes, 60) === 0
		? `${Num.divideUnsafe(minutes, 60)} ${minutes === 60 ? "hour" : "hours"}`
		: `${minutes} ${minutes === 1 ? "minute" : "minutes"}`

const share = (part: number, total: number) =>
	total === 0
		? "0%"
		: `${Num.divideUnsafe(Num.round(Num.multiply(Num.divideUnsafe(part, total), 1000), 0), 10)}%`

const signalLine = (h: H, entry: V2IngestRulePreviewSignal, isDrop: boolean) => {
	const noun = NOUNS[entry.signal]
	const counted = isDrop ? entry.estimated_dropped : entry.matched
	const verb = isDrop ? "Would drop" : "Matches"
	const services = Arr.take(entry.services, TOP_SERVICES)
	return VStack(h, { gap: "0.5" }).children(
		Typography(h, { size: "sm", weight: "medium", numeric: true, as: "p" }).children(
			`${verb} ${formatNumber(counted)} of ${formatNumber(entry.stored)} ${noun} (${share(counted, entry.stored)})`,
		),
		isDrop && entry.estimated_dropped_bytes > 0
			? [
					Typography(h, { size: "xs", tone: "muted", numeric: true, as: "p" }).children(
						`About ${formatStorageBytes(entry.estimated_dropped_bytes)} kept off the bill`,
					),
				]
			: [],
		entry.scanned_minutes < Num.multiply(24, 60)
			? [
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						`Rates from the last ${scannedLabel(entry.scanned_minutes)}, applied to the day`,
					),
				]
			: [],
		services.length > 0 && entry.matched < entry.stored
			? [
					Typography(h, {
						size: "xs",
						tone: "muted",
						numeric: true,
						truncate: true,
						as: "p",
					}).children(
						Arr.join(
							Arr.map(
								services,
								(service) => `${service.service_name} ${formatNumber(service.matched)}`,
							),
							" · ",
						),
					),
				]
			: [],
	)
}

/** Empty while the draft cannot be counted; the sample below says what to fix. */
export const estimateBlock = (h: H, v: V) => {
	if (estimateParamsOf(v.draft) === null) return h.div
	const isDrop = v.draft.actionType === "drop"
	return VStack(h, { gap: "2", className: "border-b px-4 py-3" }).children(
		Eyebrow(h, { as: "div" }, ["Last 24 hours, stored"]),
		matchRead(v.queries.estimate, {
			onEmpty: () =>
				VStack(h, { gap: "1" }).children(
					Skeleton(h, { className: "h-4 w-52" }),
					Skeleton(h, { className: "h-3 w-32" }),
				),
			onFailure: (failure) =>
				// A rule the preview cannot run (a pattern RE2 refuses) is an answer, not an outage.
				failure.code === "ingest_rule_invalid"
					? Typography(h, { size: "xs", tone: "muted", as: "p" }).children(failure.message)
					: HStack(h, { gap: "2", align: "center" }).children(
							Typography(h, { size: "xs", tone: "muted" }).children(
								"Couldn't count the last 24 hours.",
							),
							TextLinkButton(h)
								.on("click", Message.ClickedRetryEstimate())
								.children("Try again"),
						),
			onData: (estimate) =>
				estimate.signals.length === 0
					? Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
							"Only logs and traces are counted.",
						)
					: VStack(h, { gap: "2" }).children(
							Arr.map(estimate.signals, (entry) => signalLine(h, entry, isDrop)),
						),
		}),
	)
}

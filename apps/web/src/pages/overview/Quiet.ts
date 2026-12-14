// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Overview for a workspace with no telemetry in the window: one status card, not empty cards. */
import type { Html } from "effect/ui/html"
import { Array as Arr, Number as Num, Order, String as Str } from "effect"
import { cn } from "@maple/ui/lib/utils"
import type { SignalPresences } from "@maple/views/data/signal-presence"
import { Card } from "@maple/views/kit/Card"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { LinkButton } from "@maple/views/kit/Button"
import { SIGNAL_COPY } from "@maple/views/kit/signal-empty-state.helpers"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { timestampDistance } from "@maple/views/kit/timestamp.helpers"
import { Typography } from "@maple/views/kit/Typography"
import { docsUrl } from "../../kit/docs"
import { AppRoute, hrefOf } from "../../route"

/** The signals the Services and Telemetry cards are drawn from. */
const SIGNALS = ["traces", "logs", "metrics"] as const
type Signal = (typeof SIGNALS)[number]

type Row = Readonly<{ signal: Signal; lastSeenMs: number | null }>

/** `Never`: nothing ever arrived. `Stopped`: data arrived before the window and none since. */
export type Quiet =
	| Readonly<{ _tag: "Never"; rows: ReadonlyArray<Row> }>
	| Readonly<{ _tag: "Stopped"; rows: ReadonlyArray<Row>; lastSeenMs: number }>

/** The longest window the Overview's time picker offers: 30 days. */
const LONGEST_WINDOW_MS = 2_592_000_000

/**
 * Whether the window has no telemetry at all, read from presence alone. `null` while presence is
 * unread, failed or unknown for any signal: an unanswered probe never hides the cards.
 */
export const quietOf = (presence: SignalPresences | null, windowStartMs: number): Quiet | null => {
	if (presence === null) return null
	const rows = Arr.map(SIGNALS, (signal): Row | null => {
		const seen = presence[signal]
		if (seen === undefined) return { signal, lastSeenMs: null }
		if (seen.status === "unknown") return null
		return { signal, lastSeenMs: seen.status === "absent" ? null : seen.lastSeenMs }
	})
	if (Arr.some(rows, (row) => row === null)) return null
	const known = Arr.filter(rows, (row): row is Row => row !== null)
	const seen = Arr.flatMap(known, (row) => (row.lastSeenMs === null ? [] : [row.lastSeenMs]))
	const lastSeenMs = Arr.isArrayNonEmpty(seen) ? Arr.max(seen, Order.Number) : null
	if (lastSeenMs === null) return { _tag: "Never", rows: known }
	return lastSeenMs < windowStartMs ? { _tag: "Stopped", rows: known, lastSeenMs } : null
}

type Clock = Readonly<{ nowMs: number; timeZone: string }>

/** "Sep 22, 12:00" in the page's zone: the day matters, the seconds do not. */
const dayAndTime = (epochMs: number, timeZone: string) =>
	new Intl.DateTimeFormat("en-US", {
		timeZone,
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).format(epochMs)

/** "9 days", for the heading: the distance without its "ago". */
const gapText = (lastSeenMs: number, nowMs: number) =>
	Str.replace(/ ago$/, "")(timestampDistance(lastSeenMs, nowMs))

/** Each signal on its own line: when it last arrived, or what it would show. */
const SignalRow = <M>(h: Html.H<M>, row: Row, clock: Clock, withPurpose: boolean) => {
	const copy = SIGNAL_COPY[row.signal]
	return HStack(h, { gap: "3", className: "min-w-0 py-2.5" })
		.key(row.signal)
		.children(
			Icon(h, copy.icon, { size: 16, className: "shrink-0 text-muted-foreground" }),
			VStack(h, { gap: "0.5", className: "min-w-0 flex-1" }).children(
				Typography(h, { size: "ui", weight: "medium", className: "capitalize" }).children(copy.noun),
				withPurpose
					? Typography(h, { as: "p", size: "xs", tone: "muted" }).children(copy.purpose)
					: null,
			),
			row.lastSeenMs === null
				? HStack(h, { gap: "1.5", className: "shrink-0" }).children(
						StatusDot(h, { tone: "neutral" }),
						Typography(h, { size: "xs", tone: "muted" }).children("Never received"),
					)
				: HStack(h, { gap: "1.5", className: "shrink-0" }).children(
						StatusDot(h, { tone: "warn" }),
						Typography(h, { size: "xs", tone: "muted" }).children(
							Timestamp(h, {
								value: row.lastSeenMs,
								format: "relative",
								nowMs: clock.nowMs,
								timeZone: clock.timeZone,
								prefix: "Last received",
							}),
						),
					),
		)
}

/** Some history before the last data, so the track reads as a line that stopped, not a dot. */
const LEAD = "18%"

/** The stretch since the last data: a solid track up to it, a dashed gap to now. */
const GapTrack = <M>(h: Html.H<M>, lastSeenMs: number, clock: Clock) => {
	return VStack(h, { gap: "2", className: "pt-1" }).children(
		h.div.attrs({ "aria-hidden": "true", class: "relative h-2" }).children(
			h.div.class("absolute inset-y-0 left-0 rounded-full bg-muted-foreground/40").style({
				width: LEAD,
			}),
			h.div
				.class(
					"absolute top-1/2 right-0 -translate-y-1/2 border-t border-dashed border-border-strong",
				)
				.style({ left: LEAD }),
			h.div
				.class(
					"absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-severity-warn",
				)
				.style({ left: LEAD }),
			h.div.class(
				"absolute top-1/2 right-0 size-2 -translate-y-1/2 rounded-full border border-border-strong bg-background",
			),
		),
		HStack(h, { justify: "between", gap: "3" }).children(
			Typography(h, { size: "xs", tone: "muted" }).children(
				Timestamp(h, {
					value: lastSeenMs,
					timeZone: clock.timeZone,
					label: dayAndTime(lastSeenMs, clock.timeZone),
					prefix: "Last data",
				}),
			),
			Typography(h, { size: "xs", tone: "muted", className: "tabular-nums" }).children(
				`${gapText(lastSeenMs, clock.nowMs)} without data`,
			),
			Typography(h, { size: "xs", tone: "muted" }).children("Now"),
		),
	)
}

const copyOf = (quiet: Quiet, clock: Clock) => {
	if (quiet._tag === "Never")
		return {
			title: "Waiting for your first data",
			body: "Nothing has reached this workspace yet. Connect a service and this page fills in with its requests, errors, latency and logs.",
		}
	const stopped = Arr.filter(quiet.rows, (row) => row.lastSeenMs !== null)
	const names = Arr.map(stopped, (row) => SIGNAL_COPY[row.signal].noun)
	const list =
		names.length > 1
			? `${Arr.join(Arr.dropRight(names, 1), ", ")} and ${names.at(-1)}`
			: Arr.join(names, "")
	return {
		title: `No data for ${gapText(quiet.lastSeenMs, clock.nowMs)}`,
		body: `This workspace used to receive ${list}, then stopped. A redeploy without the exporter, a rotated ingest key or a new collector endpoint are the usual causes.`,
	}
}

/** The card that stands in for the Services and Telemetry cards while the window is empty. */
export const QuietPanel = <M>(
	h: Html.H<M>,
	quiet: Quiet,
	clock: Clock,
	/** Where the time range covering the last data points, or `null` when it is older than the picker reaches. */
	widerHref: string | null,
) => {
	const { title, body } = copyOf(quiet, clock)
	const isNever = quiet._tag === "Never"
	return Card(h, "@container/quiet gap-0 overflow-hidden p-0").children(
		h.div.class("grid min-w-0 grid-cols-1 @3xl/quiet:grid-cols-[minmax(0,1fr)_minmax(0,24rem)]").children(
			VStack(h, { gap: "4", className: "min-w-0 p-6" }).children(
				HStack(h, { gap: "2", className: "text-muted-foreground" }).children(
					Icon(h, isNever ? "PlugIcon" : "PulseIcon", { size: 16, className: "shrink-0" }),
					Typography(h, { size: "xs", weight: "medium", tone: "muted" }).children(
						isNever ? "Not connected" : "Telemetry stopped",
					),
				),
				VStack(h, { gap: "2", className: "min-w-0" }).children(
					Heading(h, { level: 2, variant: "title", className: "text-balance" }).children(title),
					Typography(h, {
						as: "p",
						size: "sm",
						tone: "muted",
						className: "max-w-prose text-pretty",
					}).children(body),
				),
				quiet._tag === "Stopped" ? GapTrack(h, quiet.lastSeenMs, clock) : null,
				HStack(h, { gap: "2", wrap: true, className: "pt-1" }).children(
					LinkButton(
						h,
						{
							size: "sm",
							href: isNever
								? hrefOf(AppRoute.QuickStart({ search: {} }))
								: hrefOf(AppRoute.Sources({ search: {} })),
						},
						[isNever ? "Connect a service" : "Check your sources"],
					),
					isNever || widerHref === null
						? null
						: LinkButton(h, { size: "sm", variant: "outline", href: widerHref }, [
								"Show when it stopped",
							]),
					DocsLink(
						h,
						docsUrl(isNever ? "quickstart" : "instrumentation"),
						isNever ? "Setup guide" : "Instrumentation guide",
					),
				),
			),
			h.div
				.class(
					cn(
						"min-w-0 border-t border-border px-6 py-3",
						"@3xl/quiet:border-t-0 @3xl/quiet:border-l @3xl/quiet:py-4",
					),
				)
				.children(
					Typography(h, {
						as: "p",
						size: "xs",
						weight: "medium",
						tone: "muted",
						className: "pb-1",
					}).children("Signals"),
					h.div
						.class("divide-y divide-border")
						.children(Arr.map(quiet.rows, (row) => SignalRow(h, row, clock, isNever))),
				),
		),
	)
}

/** The picker reaches back 30 days: a gap longer than that has no range to show. */
export const reachesLastData = (lastSeenMs: number, nowMs: number) =>
	Num.subtract(nowMs, lastSeenMs) < LONGEST_WINDOW_MS

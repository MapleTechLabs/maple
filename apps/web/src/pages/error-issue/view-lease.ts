// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Num from "effect/Number"
import { PI } from "@maple/math"
import type { ActorDocument } from "@maple/domain/http"
import { formatCountdown, toEpochMs } from "@maple/ui/lib/time-format"
import { cn } from "@maple/ui/lib/utils"
import { ActorChip } from "../../kit/IssueActor"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import type { Html } from "effect/ui/html"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Panel } from "@maple/views/kit/Panel"
import { styleText } from "@maple/views/kit/style-text"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"

const DANGER_MS = 60_000
const RING_SIZE = 36
const RING_RADIUS = 14
const RING_CIRCUMFERENCE = Num.multiply(Num.multiply(2, PI), RING_RADIUS)
const CENTER = String(Num.divideUnsafe(RING_SIZE, 2))

const isoMs = (iso: string): number | null => {
	const ms = toEpochMs(iso)
	return Number.isNaN(ms) ? null : ms
}

const ringCircle = <M>(h: Html.H<M>, attributes: Readonly<Record<string, string>>) =>
	h.circle.attrs({ cx: CENTER, cy: CENTER, r: String(RING_RADIUS), ...attributes })

export const LeaseHud = <M>(
	h: Html.H<M>,
	lease: Readonly<{ leaseHolder: ActorDocument; leaseExpiresAt: string; claimedAt: string | null }>,
	nowMs: number,
) => {
	const expiresMs = isoMs(lease.leaseExpiresAt)
	if (expiresMs === null) return null
	const claimedMs = lease.claimedAt === null ? null : isoMs(lease.claimedAt)
	const remainingMs = Num.ReducerMax.combine(0, Num.subtract(expiresMs, nowMs))
	const durationMs =
		claimedMs !== null && expiresMs > claimedMs
			? Num.subtract(expiresMs, claimedMs)
			: Num.ReducerMax.combine(remainingMs, Num.multiply(15, 60_000))
	const progress = durationMs > 0 ? Num.ReducerMin.combine(1, Num.divideUnsafe(remainingMs, durationMs)) : 0
	const isDanger = remainingMs > 0 && remainingMs < DANGER_MS
	const isExpired = remainingMs === 0
	const ringColor = isExpired
		? "var(--muted-foreground)"
		: isDanger
			? "var(--severity-error)"
			: "var(--primary)"
	const size = String(RING_SIZE)
	return Panel(h, {
		tone: "faint",
		edge: isDanger ? "crit" : "subtle",
		className: "flex-row items-center gap-3 px-3 py-2.5",
	}).children(
		h.div
			.class("relative shrink-0")
			.attr("style", styleText({ width: `${RING_SIZE}px`, height: `${RING_SIZE}px` }))
			.children(
				h.svg
					.attrs({
						width: size,
						height: size,
						viewBox: `0 0 ${size} ${size}`,
						"aria-hidden": "true",
					})
					.children(
						ringCircle(h, { stroke: "var(--border)", "stroke-width": "3", fill: "none" }),
						ringCircle(h, {
							stroke: ringColor,
							"stroke-width": "3",
							fill: "none",
							"stroke-linecap": "round",
							"stroke-dasharray": String(RING_CIRCUMFERENCE),
							"stroke-dashoffset": String(
								Num.multiply(RING_CIRCUMFERENCE, Num.subtract(1, progress)),
							),
							transform: `rotate(-90 ${CENTER} ${CENTER})`,
							style: "transition: stroke-dashoffset 0.5s linear, stroke 0.3s;",
						}),
					),
			),
		VStack(h, { gap: "1", shrink: true, grow: true }).children(
			HStack(h, { gap: "3", align: "baseline", justify: "between" }).children(
				Eyebrow(h, { className: hstackClass({ gap: "2" }) }, [
					StatusDot(h, { tone: isExpired ? "neutral" : isDanger ? "crit" : "live" }),
					isExpired ? "Lease expired" : "Active lease",
				]),
				h.span
					.class(
						cn(
							"text-base font-semibold tabular-nums leading-none",
							isExpired
								? "text-muted-foreground"
								: isDanger
									? "text-severity-error"
									: "text-foreground",
						),
					)
					.children(formatCountdown(remainingMs)),
			),
			HStack(h, {
				gap: "1.5",
				shrink: true,
				className: typographyClass({ size: "xs", tone: "muted" }),
			}).children(
				h.span.class("shrink-0").children("held by"),
				ActorChip(h, lease.leaseHolder, "min-w-0"),
			),
		),
	)
}

// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { V2Source } from "@maple/domain/http/v2"
import { isPushSourcePlatform } from "@maple/primitives"
import { formatRelativeTime } from "@maple/ui/lib/time-format"
import { cn } from "@maple/ui/lib/utils"
import type { Html } from "effect/ui/html"
import { Icon } from "@maple/views/kit/Icon"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import type { PlatformMeta } from "../pages/sources/model/kit/platforms"
import { rollupLabel, type StatusBadgeOptions, sourceStatusLabel } from "../pages/sources/model/kit/status"

// A source's platform tile and status badge (Effect UI), as `page/sources/kit`'s `platformTile` and
// `sourceStatusBadge`.

/** A source's mark in a small bordered tile, the same frame the integrations catalog uses. */
export const PlatformTile = <M>(h: Html.H<M>, meta: PlatformMeta, size: "sm" | "md" = "md") =>
	h.span
		.attrs({
			"aria-hidden": "true",
			class:
				size === "sm"
					? "bg-card inline-flex size-7 shrink-0 items-center justify-center rounded-md border"
					: "bg-card inline-flex size-10 shrink-0 items-center justify-center rounded-lg border",
		})
		.children(Icon(h, meta.icon, { size: size === "sm" ? 14 : 18 }))

const TONE = {
	pending: "neutral",
	healthy: "ok",
	stale: "warn",
	failing: "crit",
	paused: "warn",
	disconnected: "crit",
} as const satisfies Record<V2Source["health"]["status"], "neutral" | "ok" | "warn" | "crit">

/** What a source's last arrival is called: an integration syncs, a push source sends data. */
const lastSeenWord = (source: V2Source): string =>
	isPushSourcePlatform(source.platform) ? "last data" : "last sync"

/** The status, when data last arrived and how many of its parts are unhealthy, as `sourceStatusBadge`. */
export const SourceStatusBadge = <M>(h: Html.H<M>, source: V2Source, options: StatusBadgeOptions) => {
	const { status, last_data_at: lastDataAt } = source.health
	const label = sourceStatusLabel(status)
	const prefix = status === "healthy" ? "" : `${lastSeenWord(source)} `
	const time =
		options.showTime !== false && lastDataAt !== null
			? {
					lastDataAt,
					timeZone: options.timeZone,
					text: `${prefix}${formatRelativeTime(lastDataAt, options.nowMs)}`,
				}
			: null
	const rollup = options.hideRollup === true ? null : rollupLabel(source)
	const full = Arr.join(
		Arr.filter([label, time?.text ?? null, rollup], (part) => part !== null),
		" · ",
	)
	return h.span
		.class(cn("inline-flex max-w-full min-w-0 items-center gap-2 text-sm", options.className))
		.children(
			StatusDot(h, { tone: TONE[status], size: "lg" }),
			Typography(h, { truncate: true })
				.attr("title", full)
				.children(
					label,
					time !== null &&
						Typography(h, { tone: "muted" }).children(
							" ",
							"· ",
							prefix,
							Timestamp(h, {
								value: time.lastDataAt,
								format: "relative",
								nowMs: options.nowMs,
								timeZone: time.timeZone,
							}),
						),
					rollup !== null && Typography(h, { tone: "muted" }).children(" ", "· ", rollup),
				),
		)
}

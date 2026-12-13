// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The frame's small views: the lockup, the sidebar's ingest pill and the stale-data notice. */
import type { Html } from "effect/ui/html"
import { TONE_BORDER, TONE_SOFT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"
import type { Option } from "effect"
import type { ServerState } from "../../server/state"
import { describeStatus, type Notice, STATUS_TONE } from "../status"

/** The lockup: `maple` in the display face, `local` in mono. */
export const Lockup = <M>(h: Html.H<M>) =>
	HStack(h, { as: "span", gap: "1.5", className: "shrink-0" }).children(
		Icon(h, "MapleMark", { size: 16, className: "shrink-0 text-brand-maple" }),
		Typography(h, {
			size: "sm",
			weight: "semibold",
			className: "font-display tracking-figure group-data-[collapsible=icon]:hidden",
		}).children("maple"),
		Typography(h, {
			size: "2xs",
			tone: "muted",
			weight: "medium",
			mono: true,
			className: "tracking-caption group-data-[collapsible=icon]:hidden",
		}).children("local"),
	)

/** The ingest pill: is the server up, and is telemetry arriving? */
export const IngestStatus = <M>(h: Html.H<M>, maybeState: Option.Option<ServerState>, port: string) => {
	const state = describeStatus(maybeState, port)
	const tone = STATUS_TONE[state.tone]
	return HStack(h, {
		as: "span",
		inline: true,
		shrink: true,
		gap: "1.5",
		className: cn(
			"rounded-full border px-2.5 py-1 text-xs font-medium tabular-nums group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0",
			TONE_SOFT[tone],
			TONE_BORDER[tone],
		),
	})
		.attrs({ title: state.title })
		.children(
			StatusDot(h, { tone }),
			h.span.class("truncate group-data-[collapsible=icon]:sr-only").children(state.label),
			h.span.class("sr-only").children(". ", state.title),
		)
}

/** The stale-data notice, floating over the content; Try again only where retrying helps. */
export const StaleNotice = <M>(h: Html.H<M>, notice: Notice, onRetry: M) =>
	HStack(h, {
		align: "stretch",
		justify: "center",
		className: "pointer-events-none absolute inset-x-0 bottom-4 z-20 px-4",
	}).children(
		h.output
			.class(
				cn(
					"stale-notice pointer-events-auto flex max-w-full items-center gap-2 rounded-full border bg-popover py-1 pr-1 pl-3 text-xs text-popover-foreground shadow-popup",
					TONE_BORDER[notice.tone],
					!notice.isRetrying && "pr-3",
				),
			)
			.children(
				StatusDot(h, { tone: notice.tone }),
				Typography(h, { truncate: true }).children(notice.text),
				notice.isRetrying &&
					Button(h, { shape: "pill", variant: "ghost", size: "xs" }, ["Try again"]).on(
						"click",
						onRetry,
					),
			),
	)

// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"

/**
 * Notice shown above a list drawn from a plain-HTTP `/v2` snapshot while Electric live sync is
 * unavailable (e.g. during a singleton Electric deploy): it won't update on its own until sync
 * returns, with a "Sync again" retry action.
 */
export const SyncDegradedBanner = <M>(h: Html.H<M>, subject: string, onRetry: M) =>
	HStack(h, {
		gap: "2",
		align: "start",
		className:
			"mb-3 rounded-md border border-border bg-surface-sunken p-2.5 text-xs text-muted-foreground",
	}).children(
		Icon(h, "CircleWarningIcon", { size: 14, className: "mt-0.5 shrink-0" }),
		h.span
			.class("flex-1")
			.children(
				`Live sync is unavailable, so ${subject} is a snapshot loaded over HTTP. It won't update on its own.`,
			),
		Button(h, { size: "xs", variant: "ghost", className: "-my-1 shrink-0" }, ["Sync again"]).on(
			"click",
			onRetry,
		),
	)

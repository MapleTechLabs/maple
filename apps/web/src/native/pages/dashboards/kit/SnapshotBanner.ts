// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"

/**
 * The notice over a dashboards page drawn from a frozen HTTP snapshot because live sync is down:
 * it won't update and writes are off, with Sync again. `subject` names what is shown ("this",
 * "this dashboard").
 */
export const SnapshotBanner = <M>(h: Html.H<M>, subject: string, onRetry: M) =>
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
				`Live sync is unavailable, so ${subject} is a snapshot loaded over HTTP. It won't update on its own and editing is disabled.`,
			),
		Button(h, { size: "xs", variant: "ghost", className: "-my-1 shrink-0" }, ["Sync again"]).on(
			"click",
			onRetry,
		),
	)

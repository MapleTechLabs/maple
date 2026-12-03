// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Local session page's hero, stat tiles, status badge and card frame. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { initialsFrom } from "@maple/ui/lib/initials"
import { gradientFor, isMobileDevice } from "@maple/ui/lib/replay"
import { formatSessionDuration } from "@maple/ui/lib/replay-format"
import { cn } from "@maple/ui/lib/utils"
import type { CopyStatus } from "@maple/views/kit/CopyButton"
import { Badge } from "@maple/views/kit/Display"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { Panel, PanelBody, PanelHeader } from "@maple/views/kit/Panel"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { TruncatedId } from "@maple/views/kit/TruncatedId"
import { Typography } from "@maple/views/kit/Typography"
import { DateTime } from "effect"
import { isLocalSessionLive, localSessionDurationMs } from "../../../lib/session-liveness"
import { LocalSessionDetailMessage, type SessionDetail } from "./def"

type H = Html.H<LocalSessionDetailMessage>

export const StatusBadge = (h: H, isActive: boolean) =>
	isActive
		? Badge(h, { variant: "ok", pill: true, className: "gap-1.5" }).children(
				StatusDot(h, { tone: "ok" }),
				"Active",
			)
		: Badge(h, { variant: "muted", pill: true }).children("Ended")

const StatTile = (h: H, label: string, value: string, isDanger = false) =>
	h.div
		.class("rounded-md border bg-card px-3 py-2.5")
		.children(
			Typography(h, { as: "p", size: "xs", tone: "muted" }).children(label),
			h.p
				.class(
					cn(
						"mt-1 text-2xl font-semibold tabular-nums tracking-tight",
						isDanger && "text-severity-error",
					),
				)
				.children(value),
		)

export const Card = <R>(h: H, title: string, body: View.Content<LocalSessionDetailMessage, R>) =>
	Panel(h).children(PanelHeader(h, { title }), PanelBody(h, "p-4").children(body))

export const Hero = (
	h: H,
	session: SessionDetail,
	options: Readonly<{
		sessionId: string
		label: string
		nowMs: number
		timeZone: string
		copyStatus: CopyStatus
	}>,
) =>
	HStack(h, { gap: "4", wrap: true, className: "border-b pb-5" }).children(
		h.div
			.class(
				`grid size-12 shrink-0 place-items-center rounded-full bg-linear-to-br ${gradientFor(options.sessionId)} text-base font-semibold text-on-fill shadow-raised`,
			)
			.children(initialsFrom(options.label)),
		h.div.class("min-w-0 flex-1").children(
			HStack(h, { gap: "2" }).children(
				Heading(h, { level: 1, variant: "title", className: "truncate" }).children(options.label),
				StatusBadge(h, isLocalSessionLive(session, options.nowMs)),
			),
			HStack(h, { gap: "3", wrap: true, className: "mt-1 text-sm text-muted-foreground" }).children(
				TruncatedId(h, {
					value: options.sessionId,
					kind: "session",
					length: 8,
					className: "text-xs",
					copy: {
						status: options.copyStatus,
						onClick: LocalSessionDetailMessage.GotCopy({ message: { _tag: "ClickedCopy" } }),
					},
				}),
				HStack(h, { as: "span", inline: true, gap: "1.5" }).children(
					Icon(h, isMobileDevice(session.deviceType) ? "MobileIcon" : "ComputerIcon", {
						className: "size-3.5",
					}),
					session.browserName || "Unknown",
					session.osName ? ` · ${session.osName}` : null,
				),
				HStack(h, { as: "span", inline: true, gap: "1.5" }).children(
					Icon(h, "ClockIcon", { className: "size-3.5" }),
					"started ",
					Timestamp(h, {
						value: DateTime.toEpochMillis(session.startTime),
						format: "relative",
						nowMs: options.nowMs,
						timeZone: options.timeZone,
					}),
				),
			),
		),
	)

export const StatTiles = (h: H, session: SessionDetail) =>
	h.div
		.class("mt-5 grid grid-cols-2 gap-3 sm:grid-cols-5")
		.children(
			StatTile(h, "Duration", formatSessionDuration(localSessionDurationMs(session))),
			StatTile(h, "Page views", String(session.pageViews)),
			StatTile(h, "Clicks", String(session.clickCount)),
			StatTile(h, "Errors", String(session.errorCount), session.errorCount > 0),
			StatTile(h, "Traces", String(session.traceIds.length)),
		)

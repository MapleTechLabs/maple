import { sessionLinkWindow, sessionRowId } from "@maple/agent-sessions"
import type { AiSessionListItem } from "@maple/domain/http"
import { countLabel, formatNumber } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { formatSessionDuration } from "@maple/ui/lib/replay-format"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { TONE_FILL } from "@maple/ui/lib/tone"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { AppRoute, hrefOf } from "../../../route"
import { orderedSearch } from "../../../route/tanstack-search"
import { vendorLabel } from "@maple/views/lib/ai-vendor"
import { ToolMessage as Message } from "./messages"
import { Array as Arr } from "effect"
import type { Html } from "effect/ui/html"
import { RelativeTime } from "../../../kit/RelativeTime"
import { LinkButton } from "@maple/views/kit/Button"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorCountPill } from "@maple/views/kit/ErrorCountPill"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { SelectableRow } from "@maple/views/kit/SelectableRow"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<Message>

type SessionRow = typeof AiSessionListItem.Type

const sessionRow = (h: H, session: SessionRow, tool: string, nowMs: number, timeZone: string) => {
	const hasErrors = session.errorSpanCount > 0
	return SelectableRow(h, {
		isSelected: false,
		className:
			"flex w-full items-center gap-4 border-b border-border px-3 py-2.5 text-left last:border-0 hover:bg-surface-sunken active:bg-surface-sunken outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
		href: `${hrefOf(AppRoute.AgentSession({ sessionId: session.sessionId, search: {} }))}${orderedSearch([
			["t", sessionLinkWindow(session).t],
			["end", sessionLinkWindow(session).end],
			["tool", tool],
			["view", "trace"],
		])}`,
	})
		.key(session.sessionId)
		.children(
			hasErrors
				? [
						h.span
							.class(`absolute inset-y-0 left-0 w-[3px] ${TONE_FILL.crit}`)
							.attr("aria-hidden", "true"),
					]
				: [],
			VStack(h, { shrink: true, grow: true, as: "span", className: "w-0 gap-px" }).children(
				Typography(h, {
					size: "sm",
					tone: "foreground",
					weight: "medium",
					mono: true,
					truncate: true,
					className: "leading-4.5",
				})
					.attr("title", session.sessionId)
					.children(sessionRowId(session.sessionId)),
				Typography(h, { size: "xs", tone: "muted", truncate: true }).children(
					vendorLabel(session.vendorId),
				),
			),
			h.span
				.class("hidden w-44 shrink-0 truncate text-xs text-muted-foreground @min-[720px]/panel:block")
				.children(
					Arr.join(
						Arr.filter([session.firstAgentName, ...session.serviceNames], (part) => part !== ""),
						" · ",
					),
				),
			h.span
				.class("hidden w-56 shrink-0 items-baseline gap-2 @min-[560px]/panel:flex")
				.children(
					h.span
						.class("text-ui font-semibold tabular-nums text-foreground")
						.children(formatSessionDuration(session.durationMs)),
					Typography(h, { size: "xs", tone: "muted", truncate: true }).children(
						countLabel(session.traceCount, "trace"),
						" ·",
						" ",
						countLabel(session.spanCount, "span"),
					),
				),
			h.span
				.class("hidden w-36 shrink-0 @min-[900px]/panel:flex")
				.children(hasErrors ? [ErrorCountPill(h, { count: session.errorSpanCount })] : []),
			RelativeTime(h, {
				value: toEpochMs(session.startTime),
				variant: "orDate",
				nowMs,
				timeZone,
				className: "shrink-0 whitespace-nowrap text-xs text-muted-foreground",
			}),
		)
}

export type SessionsPanelInputs = Readonly<{
	rows: ReadonlyArray<SessionRow>
	tool: string
	/** The sessions list under the same filters. */
	listHref: string
	isCapped: boolean
	isLoading: boolean
	failure: LoadFailure | undefined
	isWaiting: boolean
	nowMs: number
	timeZone: string
}>

export const sessionsPanel = (h: H, inputs: SessionsPanelInputs) =>
	h.section
		.class("@container/panel border-b border-border px-(--page-gutter) pt-5 pb-6")
		.attr("aria-label", `Sessions running ${inputs.tool}`)
		.children(
			HStack(h, {
				gap: "4",
				align: "center",
				justify: "between",
				wrap: true,
				className: "pb-3",
			}).children(
				HStack(h, { gap: "2.5", align: "baseline", shrink: true, className: "font-mono" }).children(
					Typography(h, { size: "xs", tone: "foreground", weight: "medium" }).children(
						"Sessions running ",
						inputs.tool,
					),
					!inputs.isLoading &&
						inputs.failure === undefined &&
						Typography(h, {
							size: "2xs",
							tone: "subtle",
							numeric: true,
							className: "leading-3.5",
						}).children(countLabel(inputs.rows.length, "session")),
				),
				LinkButton(
					h,
					{
						variant: "outline",
						size: "2xs",
						mono: true,
						href: inputs.listHref,
					},
					[
						"Open in Sessions",
						Icon(h, "ExternalLinkIcon", { size: 12, className: "text-muted-foreground" }).attr(
							"aria-hidden",
							"true",
						),
					],
				),
			),
			h.div
				.class(refreshingClass(inputs.isWaiting))
				.attr("aria-busy", inputs.isWaiting ? "true" : undefined)
				.children(
					inputs.failure !== undefined
						? [
								ErrorState(h, {
									failure: inputs.failure,
									title: `Couldn't load sessions running ${inputs.tool}`,
									onRetry: Message.ClickedReload(),
								}),
							]
						: inputs.isLoading
							? [
									SkeletonList(h, {
										rows: 3,
										rowClassName: "h-[46px]",
										className: "gap-1.5 py-3",
									}),
								]
							: inputs.rows.length === 0
								? [
										EmptyMessage(h, { mono: true, className: "py-12" }).children(
											"No sessions called ",
											inputs.tool,
											" in this window",
										),
									]
								: Arr.map(inputs.rows, (session) =>
										sessionRow(h, session, inputs.tool, inputs.nowMs, inputs.timeZone),
									),
				),
			inputs.isCapped
				? [
						h.p
							.class("px-3 pt-3 text-sm text-muted-foreground")
							.children(
								"Showing the ",
								formatNumber(inputs.rows.length),
								" most recent sessions. Narrow the time range to see older ones",
							),
					]
				: [],
		)

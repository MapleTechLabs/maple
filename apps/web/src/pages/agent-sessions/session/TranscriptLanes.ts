/** The transcript's agent lanes, parallel markers, capture notes and the load divider. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { CaptureCoverage, TranscriptPayload, TranscriptRow } from "@maple/agent-sessions"
import { countLabel, formatBytes, formatDuration } from "@maple/ui/lib/format"
import { shortId } from "@maple/ui/lib/ids"
import { cn } from "@maple/ui/lib/utils"
import { Separator, SubtleSeparator } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { FillRule } from "@maple/views/kit/Rule"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr, String as Str } from "effect"
import type { BodyHost } from "./Bodies"
import type { LoadProgress } from "./data"
import { REST_LOAD_FAILURE } from "./Frames"
import { FailedBadge } from "./Kit"
import { SessionMessage as Msg } from "./messages"
import { PayloadActions, PayloadBody, TruncatedBadge, TruncatedNote } from "./ToolIo"
import { Avatar, Clock, clockOf, LABEL, META, Row, SPEAKER } from "./TranscriptShell"

type H = Html.H<Msg>

/** Unbordered: a lane's task prompt or what a sub-agent returned. */
const PayloadSection = (
	h: H,
	host: BodyHost,
	options: Readonly<{ label: string; payload: TranscriptPayload; textKey: string }>,
) => {
	const { payload } = options
	return VStack(h, { gap: "2", className: "px-3 pt-2.5 pb-3" }).children(
		HStack(h, { gap: "2", wrap: true }).children(
			Eyebrow(h, { variant: "mono" }, [options.label]),
			Typography(h, { size: "3xs", tone: "muted", mono: true }).children(
				Arr.join(
					[
						formatBytes(payload.byteLength),
						...(payload.lineCount > 1 ? [`${payload.lineCount} lines`] : []),
					],
					" · ",
				),
			),
			payload.truncatedByEmitter && TruncatedBadge(h),
			...PayloadActions(h, host, {
				payload,
				textKey: options.textKey,
				label: Str.toLowerCase(options.label),
			}),
		),
		...PayloadBody(h, host, { payload, textKey: options.textKey, clampLines: 14 }),
		payload.truncatedByEmitter && TruncatedNote(h),
	)
}

export const LaneOpen = (
	h: H,
	host: BodyHost,
	lane: Extract<TranscriptRow, { kind: "lane-open" }>,
	context: Readonly<{ timeZone: string; nowMs: number; showPayloads: boolean }>,
) => {
	const kind =
		lane.laneKind === "subagent"
			? lane.parentAgentName === undefined
				? "subagent"
				: `subagent of ${lane.parentAgentName}`
			: `agent · trace ${shortId(lane.span.traceId, "trace")}`
	return Row(
		h,
		{
			depth: lane.depth,
			isHang: true,
			avatar: VStack(h, { align: "center", as: "span" }).children(
				h.span.attrs({ "aria-hidden": "true", class: "h-4" }),
				Avatar(h, "FaceRobotIcon", "bg-chart-1/15 text-chart-1"),
				Separator(h, "vertical", "mx-auto grow"),
			),
		},
		[
			HStack(h, { gap: "2", align: "center", className: "mt-4 h-6" }).children(
				TruncatedText(h, { text: lane.agentName, className: cn(SPEAKER, "max-w-56 shrink") }),
				Clock(h, lane.startMs, context.timeZone, context.nowMs),
				Typography(h, { ...META, className: cn("min-w-0") }).children(
					kind,
					" ",
					"· ",
					countLabel(lane.spanCount, "span"),
					" · ",
					formatDuration(lane.span.durationMs),
				),
			),
			context.showPayloads &&
				lane.args !== undefined &&
				Panel(h).children(
					PayloadSection(h, host, {
						label: "Task prompt",
						payload: lane.args,
						textKey: `${lane.key}:args-text`,
					}),
				),
		],
	)
}

export const LaneClose = (
	h: H,
	host: BodyHost,
	lane: Extract<TranscriptRow, { kind: "lane-close" }>,
	showPayloads: boolean,
) =>
	Row(
		h,
		{
			depth: lane.depth,
			isHang: true,
			avatar: h.span.attrs({
				"aria-hidden": "true",
				class: "ml-[calc(--spacing(3)-1px)] h-4 w-3 rounded-bl-md border-border border-b border-l",
			}),
		},
		[
			HStack(h, { gap: "2", align: "center", className: "pt-2 pb-0.5" }).children(
				lane.failed && FailedBadge(h),
				Typography(h, { size: "xs", tone: "muted", truncate: true, className: "min-w-0" }).children(
					lane.agentName,
					lane.failed
						? " failed"
						: lane.parentAgentName === undefined
							? " finished"
							: ` returned to ${lane.parentAgentName}`,
					" ",
					"· ",
					formatDuration(lane.durationMs),
					" · ",
					countLabel(lane.llmCalls, "LLM call"),
					" ·",
					" ",
					countLabel(lane.toolCalls, "tool call"),
				),
			),
			showPayloads &&
				lane.result !== undefined &&
				Panel(h).children(
					PayloadSection(h, host, {
						label: "Returned",
						payload: lane.result,
						textKey: `${lane.key}:result-text`,
					}),
				),
		],
	)

const ParallelRule = (h: H, label: string, range: View.Children<Msg, never>) =>
	HStack(h, { gap: "2", align: "center", className: "py-1.5 text-muted-foreground" }).children(
		Icon(h, "BranchForkIcon", { size: 12, className: "shrink-0" }),
		TruncatedText(h, { text: label, className: typographyClass({ size: "xs", weight: "medium" }) }),
		Typography(h, { ...META, className: cn("min-w-0", "shrink-0") }).children(range),
		SubtleSeparator(h, "horizontal", "min-w-6 flex-1"),
	)

type Cluster = Readonly<{
	startMs: number
	endMs: number
	overlapStartMs: number | undefined
	overlapEndMs: number | undefined
}>

const OverlapWindow = (h: H, cluster: Cluster, timeZone: string) => {
	const at = (epochMs: number) =>
		Timestamp(h, { value: epochMs, timeZone, label: clockOf(epochMs, timeZone) })
	return cluster.overlapStartMs !== undefined && cluster.overlapEndMs !== undefined
		? ["overlap ", at(cluster.overlapStartMs), " → ", at(cluster.overlapEndMs)]
		: ["interleaved ", at(cluster.startMs), " → ", at(cluster.endMs)]
}

export const ParallelMarker = (
	h: H,
	marker: Extract<TranscriptRow, { kind: "parallel" }>,
	timeZone: string,
) =>
	Row(h, { depth: marker.depth, className: "pt-4", isFlush: true }, [
		ParallelRule(
			h,
			`${Arr.join(
				Arr.map(marker.lanes, (lane) => lane.agentName),
				" and ",
			)} ran in parallel`,
			OverlapWindow(h, marker, timeZone),
		),
	])

export const ParallelTurnsMarker = (
	h: H,
	marker: Extract<TranscriptRow, { kind: "parallel-turns" }>,
	timeZone: string,
) =>
	Row(h, { depth: marker.depth, className: "pt-4", isFlush: true }, [
		ParallelRule(h, `${marker.turns.length} turns in parallel`, OverlapWindow(h, marker, timeZone)),
	])

const CAPTURES_LABEL = {
	both: "prompts and replies",
	input: "prompts but not replies",
	output: "replies but not prompts",
	none: "no message content",
} satisfies Record<CaptureCoverage, string>

export const NoteBlock = (h: H, note: Extract<TranscriptRow, { kind: "note" }>) => {
	if (note.noteKind === "capture-boundary")
		return Row(h, { depth: note.depth, className: "pt-5", isFlush: true }, [
			HStack(h, { gap: "2.5" }).children(
				Icon(h, "CircleInfoIcon", { size: 14, className: "shrink-0 text-muted-foreground" }),
				h.span.class(cn(LABEL, "text-muted-foreground")).children("Capture changes here"),
				Typography(h, { size: "xs", tone: "muted", className: "min-w-0" }).children(
					"spans below come from ",
					note.serviceName ?? "",
					", which records ",
					CAPTURES_LABEL[note.captures],
				),
				FillRule(h),
			),
		])
	const scope = note.scope === "session" ? `${note.anyCaptured ? "most of " : ""}this session` : "this turn"
	return HStack(h, {
		gap: "3",
		align: "start",
		className: "mx-2 mt-2 max-w-[924px] rounded-lg bg-surface-sunken px-4 py-3",
	}).children(
		Icon(h, "CircleInfoIcon", {
			size: 16,
			className: typographyClass({ tone: "muted", className: "mt-0.5 shrink-0" }),
		}),
		VStack(h, { gap: "1", shrink: true, className: "grow" }).children(
			h.p
				.class(cn("font-medium text-ui text-foreground"))
				.children("Message content isn't captured for ", scope),
			Typography(h, { size: "xs", tone: "muted", as: "p", className: "leading-relaxed" }).children(
				"Prompts, replies and tool payloads are opt-in. The spans carry timing, models, tokens and tool names, but no text. The structure below is complete; only the words are missing.",
			),
		),
	)
}

export const DividerBlock = (
	h: H,
	divider: Extract<TranscriptRow, { kind: "divider" }>,
	progress: LoadProgress | undefined,
	timeZone: string,
	nowMs: number,
) => {
	if (divider.dividerKind === "compaction")
		return Row(h, { depth: divider.depth, className: "py-4", isFlush: true }, [
			HStack(h, { gap: "2.5" }).children(
				Icon(h, "CompactLinesIcon", { size: 14, className: "shrink-0 text-chart-4" }),
				h.span.class(cn(LABEL, "text-chart-4")).children("Context compacted"),
				divider.startMs !== undefined && Clock(h, divider.startMs, timeZone, nowMs),
				Typography(h, { size: "xs", tone: "muted", truncate: true, className: "min-w-0" }).children(
					"history replaced with a summary: the model no longer has the messages above",
				),
				h.span.attrs({ "aria-hidden": "true", class: "h-px grow bg-chart-4/30" }),
			),
		])
	return VStack(h, {
		gap: "2",
		align: "center",
		className: "mt-8 border-input border-t border-dashed pt-6 pb-2",
	})
		.attr("data-testid", "transcript-more")
		.children(
			progress?.phase === "failed"
				? [
						ErrorState(h, {
							failure: REST_LOAD_FAILURE,
							variant: "row",
							onRetry: Msg.ClickedRetryLoad(),
							className: "w-full max-w-xl",
						}),
					]
				: [
						HStack(h, { gap: "2" }).children(
							Spinner(h, "text-muted-foreground", 13),
							h.span
								.class(cn(LABEL, "text-muted-foreground"))
								.children("Loading the rest of this session"),
						),
						h.p
							.class(cn("text-center text-ui text-muted-foreground"))
							.children(
								"The agent's later turns are still arriving. This is not where the session ended.",
							),
					],
		)
}

// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Overview's Captured line: which signals the session's instrumentation recorded. */
import type { Html } from "@effect/ui/html"
import type { SessionCoverage, SessionCoverageSignal } from "@maple/agent-sessions"
import { cn } from "@maple/ui/lib/utils"
import { HStack } from "@maple/views/kit/Stack"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"

const ROW_GRID = "grid grid-cols-[0.75rem_9.5rem_minmax(0,1fr)] items-baseline gap-x-3"

const SIGNAL_MARK = {
	captured: { glyph: "✓", tone: "text-severity-info", says: "captured:" },
	missing: { glyph: "✕", tone: "text-severity-error", says: "not captured:" },
	absent: { glyph: "–", tone: "text-foreground-subtle", says: "nothing to capture:" },
} satisfies Record<SessionCoverageSignal, { glyph: string; tone: string; says: string }>

const NO_MODEL_CALL = "No model call in this session."

type Signal = Readonly<{ label: string; state: SessionCoverageSignal; title: string; explains: string }>

/** Each signal's label and state, with the title and explanation its tooltip shows. */
const coverageSignals = (coverage: SessionCoverage): ReadonlyArray<Signal> => {
	const { usage, turns } = coverage
	return [
		{
			label: "messages",
			state: coverage.messages,
			title: "Messages",
			explains: {
				captured:
					"At least one model call recorded its prompts or its replies. Refusals and Reply length read them.",
				missing:
					"No model call recorded its prompts or replies. Refusals and Reply length go by status codes only.",
				absent: NO_MODEL_CALL,
			}[coverage.messages],
		},
		{
			label: "tool args & results",
			state: coverage.toolPayloads,
			title: "Tool arguments and results",
			explains: {
				captured: "At least one tool call recorded its arguments or result. Tool errors reads them.",
				missing: "No tool call recorded its arguments or result. A failed call has only its status.",
				absent: "No tool was called in this session.",
			}[coverage.toolPayloads],
		},
		{
			label: usage === "absent" || usage === "none" ? "token usage" : `token usage ${usage}`,
			state: usage === "absent" ? "absent" : usage === "none" ? "missing" : "captured",
			title: "Token usage",
			explains:
				usage === "per-call" || usage === "roll-up"
					? "Every model call reported its tokens. Context window and Prompt cache read them."
					: usage === "session-level"
						? "Tokens were reported once for the whole session, not per call. Context window and Prompt cache cannot follow them."
						: usage === "none"
							? "No span reported token usage."
							: NO_MODEL_CALL,
		},
		{
			label: "cost",
			state: coverage.cost,
			title: "Cost",
			explains: {
				captured: "Instrumentation reported a session cost. Not a bill.",
				missing: "No span reported a cost. Maple prices nothing itself.",
				absent: NO_MODEL_CALL,
			}[coverage.cost],
		},
		{
			label:
				turns === "conversation"
					? "turns by conversation id"
					: turns === "agent-root"
						? "turns by agent root"
						: "turns by trace",
			// One turn per trace is the floor, not a turn key; the other two found real turn boundaries.
			state: turns === "conversation" || turns === "agent-root" ? "captured" : "missing",
			title: "Turns",
			explains:
				turns === "conversation"
					? "Turns follow the conversation id on the spans."
					: turns === "agent-root"
						? "Turns follow each agent's root span."
						: "No conversation id or agent root on the spans, so each trace is one turn. Stalls reads a guess.",
		},
	]
}

export const CoverageLine = <M>(h: Html.H<M>, coverage: SessionCoverage) =>
	h.p.class(cn(ROW_GRID, "text-xs")).children(
		h.span,
		Typography(h, { tone: "muted" }).children("Captured"),
		HStack(h, { align: "stretch", wrap: true, as: "span", className: "gap-x-4 gap-y-1" }).children(
			...Arr.map(coverageSignals(coverage), (signal) => {
				const mark = SIGNAL_MARK[signal.state]
				return h.span
					.key(signal.label)
					.attrs({
						class: cn(
							"flex cursor-default items-baseline gap-1.5",
							signal.state === "captured" ? "text-muted-foreground" : "text-foreground-subtle",
							signal.state === "missing" && "line-through",
						),
						"data-base-ui-tooltip-trigger": "",
						"data-slot": "tooltip-trigger",
						tabindex: "0",
						...tooltipTrigger(`${signal.title}\n${signal.explains}`),
					})
					.children(
						h.span.attrs({ "aria-hidden": "true", class: mark.tone }).children(mark.glyph),
						h.span.class("sr-only").children(mark.says),
						signal.label,
					)
			}),
		),
	)

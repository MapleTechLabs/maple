// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import {
	CopyButtonEvents,
	CopyButtonMessage,
	CopyButtonModel,
	CopyIndicator,
	WaitCopyStatus,
	WriteClipboard,
} from "@maple/views/kit/CopyButton"
import { Icon } from "@maple/views/kit/Icon"
import { CopyStatus } from "@maple/views/kit/copy-button.helpers"
import { Number as Num, Array as Arr, Schema } from "effect"
import { AGENT_LABELS, AGENT_MARKS } from "./guided-setup"

// maple.dev's "Build with your agent" (Effect UI), as `page/kit/guided-setup`'s
// `agentPromptButton`: copies one prompt for Claude Code, Codex or Cursor, and owns its copy status.

const AgentPromptButtonDef = Html.component({
	name: "AgentPromptButton",
	props: Schema.Struct({ prompt: Schema.String }),
	model: CopyButtonModel,
	message: CopyButtonMessage,
	events: CopyButtonEvents,
})

/** The agent marks, overlapped, each nudged a little further on hover. */
const Marks = <M>(h: Html.H<M>) =>
	h.span.attrs({ "aria-hidden": "true", class: "flex" }).children(
		Arr.map(AGENT_MARKS, (mark, index) =>
			h.span
				.attrs({
					style: `--n:${index}`,
					class: cn(
						"agent-prompt__mark grid size-6 place-items-center rounded-full border border-border bg-card ring-2 ring-background transition-transform duration-200 ease-out",
						index > 0 && "-ml-1.5",
						index === 1 && "group-hover/agent:translate-x-0.5",
						index === 2 && "group-hover/agent:translate-x-1",
					),
				})
				.children(Icon(h, mark.name, { size: 14, className: mark.className })),
		),
	)

/**
 * Every label stays in the grid, so the button keeps the longest one's width; the current one's
 * letters blur in (`theme.css` `.agent-prompt`).
 */
const Labels = <M>(h: Html.H<M>, status: CopyStatus) =>
	h.span.class("agent-prompt__text").children(
		h.span.attrs({ class: "sr-only", "aria-live": "polite" }).children(AGENT_LABELS[status]),
		Arr.map(CopyStatus.literals, (state) =>
			h.span
				.attrs({ "aria-hidden": "true", class: "agent-prompt__label", "data-label": state })
				.children(
					Arr.map(Array.from(AGENT_LABELS[state]), (char, index) =>
						h.span.attr("style", `--i:${index}`).children(char),
					),
				),
		),
	)

export const AgentPromptButton = AgentPromptButtonDef.make({
	init: () => ({ status: "idle", generation: 0 }),
	update: {
		ClickedCopy: ($) => {
			const generation = Num.increment($.model.generation)
			return $.evolve({ generation }).run(WriteClipboard.make({ text: $.props.prompt, generation }))
		},
		// A result shows only when it is the latest copy's; its hold starts with it.
		SucceededWriteClipboard: ($, { generation }) =>
			generation === $.model.generation
				? $.evolve({ status: "copied" })
						.run(WaitCopyStatus.make({ generation }))
						.emit(CopyButtonEvents.Copied())
				: $.model,
		FailedWriteClipboard: ($, { generation }) =>
			generation === $.model.generation
				? $.evolve({ status: "error" })
						.run(WaitCopyStatus.make({ generation }))
						.emit(CopyButtonEvents.FailedCopy())
				: $.model,
		CompletedWaitCopyStatus: ($, { generation }) =>
			generation === $.model.generation ? $.evolve({ status: "idle" }) : $.model,
	},
	view: (h, model) =>
		Button(
			h,
			{
				variant: "outline",
				size: "lg",
				className: "agent-prompt group/agent w-full justify-between gap-3",
			},
			[
				h.span.class("flex items-center gap-3").children(Marks(h), Labels(h, model.status)),
				CopyIndicator(h, { status: model.status, iconSize: 14 }),
			],
		)
			.attrs({
				"data-copy-state": model.status,
				title: "Copy a setup prompt for Claude Code, Codex or Cursor",
			})
			.on("click", CopyButtonMessage.ClickedCopy()),
})

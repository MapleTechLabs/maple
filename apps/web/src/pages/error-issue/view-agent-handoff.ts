import type { AiCardGate } from "@maple/domain/billing"
import type { ErrorIssueDocument } from "@maple/domain/http"
import type { V2Investigation } from "@maple/domain/http/v2"
import { agentPromptFromIssue } from "../../kit/agent-debug-prompt"
import { docsUrl } from "../../kit/docs"
import { AppRoute, hrefOf } from "../../route"
import { CopyButton } from "@maple/views/kit/CopyButton"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { IssueMessage } from "./messages"
import { canRunInvestigations, type IssueView } from "./view-context"
import { AiCardAction } from "../../kit/AiCardGate"
import { Array as Arr, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { DisclosureStrip } from "../../kit/DisclosureStrip"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<IssueMessage>

const AGENTS: ReadonlyArray<readonly [string, IconName]> = [
	["Claude Code", "ClaudeIcon"],
	["Cursor", "CursorIcon"],
	["Codex", "OpenAiIcon"],
]

/** The agents the prompt is written for, as small overlapping glyph tiles beside the title. */
const agentGlyphs = (h: H) =>
	HStack(h, { align: "stretch", as: "span", className: "shrink-0 -space-x-1" })
		.attr("aria-hidden", "true")
		.children(
			Arr.map(AGENTS, ([name, glyph]) =>
				HStack(h, {
					align: "center",
					justify: "center",
					as: "span",
					className: "size-5 rounded-sm border bg-surface-sunken text-foreground ring-2 ring-card",
				})
					.attr("title", name)
					.key(name)
					.children(Icon(h, glyph, { size: 11 })),
			),
		)

/** A row's mark: one glyph in a small sunken tile, the same size on every row so the titles align. */
const markTile = (h: H, glyph: IconName) =>
	HStack(h, {
		align: "center",
		justify: "center",
		as: "span",
		className: "size-8 shrink-0 rounded-md border bg-surface-sunken text-muted-foreground",
	})
		.attr("aria-hidden", "true")
		.children(Icon(h, glyph, { size: 15 }))

/** One way to get it fixed, as a row: its mark, a title over one line of what it does, its actions. */
const lane = (
	h: H,
	options: Readonly<{
		glyph: IconName
		title: string
		/** Beside the title: the agents' glyphs, an investigation's status. */
		titleAside?: View.Content<IssueMessage>
		note: View.Content<IssueMessage> | string
		actions: ReadonlyArray<View.Content<IssueMessage>>
	}>,
) =>
	HStack(h, {
		gap: "4",
		align: "center",
		justify: "between",
		wrap: true,
		className: stripClass("row", "py-3"),
	}).children(
		HStack(h, { gap: "3", align: "center", shrink: true, className: "min-w-0 flex-1 basis-72" }).children(
			markTile(h, options.glyph),
			VStack(h, { gap: "0.5", shrink: true, className: "min-w-0" }).children(
				HStack(h, { gap: "2", align: "center", wrap: true }).children(
					Typography(h, { size: "sm", tone: "foreground", weight: "medium" }).children(
						options.title,
					),
					options.titleAside === undefined ? [] : [options.titleAside],
				),
				Typography(h, { size: "xs", tone: "muted", as: "p", truncate: true }).children(options.note),
			),
		),
		HStack(h, { gap: "1", align: "center", className: "shrink-0" }).children(options.actions),
	)

const agentLane = (h: H, prompt: string) =>
	lane(h, {
		glyph: "SquareTerminalIcon",
		title: "Hand it to your coding agent",
		titleAside: agentGlyphs(h),
		note: "Works it over the Maple MCP server and links the fix here.",
		actions: [
			CopyButton(h, {
				key: "issue-prompt-copy",
				props: {
					value: prompt,
					label: "agent prompt",
					idleLabel: "Copy prompt",
					copiedLabel: "Copied",
					variant: "default",
					size: "sm",
					keepsFillInk: true,
				},
			}),
			LinkButton(h, { size: "sm", variant: "ghost", href: docsUrl("mcp") }, [
				Icon(h, "PlugIcon"),
				"Set up MCP",
			]).attrs({ target: "_blank", rel: "noopener noreferrer" }),
		],
	})

const sentenceCase = (text: string): string =>
	`${Str.toUpperCase(Str.slice(0, 1)(text))}${Str.slice(1)(text)}`

const investigationSummary = (investigation: V2Investigation): string =>
	investigation.report?.suspectedCause ??
	(investigation.status === "investigating"
		? "Gathering evidence from traces, logs and recent deploys."
		: (investigation.error ?? "Finished without a diagnosis."))

const investigationLane = (
	h: H,
	investigation: V2Investigation | null,
	isStarting: boolean,
	/** The list of earlier investigations could not be read, so there may be one. */
	isUnread: boolean,
	aiCardGate: AiCardGate | undefined,
) =>
	investigation === null
		? lane(h, {
				glyph: "PulseIcon",
				title: "Let Maple find the root cause",
				note: isUnread
					? "Couldn't check for an earlier investigation. Reload the page before starting one."
					: "Reads traces, logs and deploys, and writes up a diagnosis.",
				actions: [
					aiCardGate === undefined
						? Button(h, { size: "sm", variant: "outline", isDisabled: isStarting || isUnread }, [
								Icon(h, "PulseIcon"),
								isStarting ? "Starting…" : "Start investigation",
							]).on("click", IssueMessage.ClickedInvestigate())
						: AiCardAction(h, aiCardGate),
				],
			})
		: lane(h, {
				glyph: "PulseIcon",
				title: "Maple investigation",
				titleAside: Badge(h, { variant: "outline" }).children(
					sentenceCase(investigation.status),
					investigation.confidence ? [` · ${investigation.confidence} confidence`] : [],
				),
				note: investigationSummary(investigation),
				actions: [
					LinkButton(
						h,
						{
							size: "sm",
							variant: "outline",
							href: hrefOf(AppRoute.Investigation({ id: investigation.id, search: {} })),
						},
						[Icon(h, "PulseIcon"), "Open investigation"],
					),
				],
			})

/** The prompt exactly as it copies, behind a disclosure. */
const promptPreview = (h: H, prompt: string) =>
	DisclosureStrip(h, { label: "Preview the prompt", text: prompt })

export const GetItFixedPanel = (
	h: H,
	view: IssueView,
	issue: ErrorIssueDocument,
	investigation: V2Investigation | null,
	aiCardGate: AiCardGate | undefined,
) => {
	const maple = investigationLane(
		h,
		investigation,
		view.model.isStartingInvestigation,
		AsyncResult.isFailure(view.reads.investigations),
		aiCardGate,
	)
	// The prompt drives the error tools, so alert issues get Maple's lane alone. So does a viewer
	// who cannot run one: the prompt tells an agent to claim and fix the issue.
	if (issue.kind !== "error" || !canRunInvestigations(view))
		return Panel(h, { className: "shrink-0 overflow-hidden" })
			.attr("aria-label", "Get it fixed")
			.children(h.div(maple))
	const prompt = agentPromptFromIssue(issue)
	// Two rows, no header: the headlines say what each path does, so the panel stays short.
	return Panel(h, { className: "shrink-0 overflow-hidden" })
		.attr("aria-label", "Get it fixed")
		.children(h.div(agentLane(h, prompt), maple), promptPreview(h, prompt))
}

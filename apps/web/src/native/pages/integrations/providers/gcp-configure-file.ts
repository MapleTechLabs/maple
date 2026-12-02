// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The setup file on the Set up step, as `view-gcp-configure-script`: the script or the Terraform or
 * Alchemy file with Copy, the coding-agent prompt in its place on request, folded until "Show all".
 */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { countLabel } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { CopyButton, CopyButtonView } from "@maple/views/kit/CopyButton"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { stripClass } from "@maple/views/ui/rule"
import { String as Str } from "effect"
import { REPLAY_BLOCK_CLASS } from "../../../../page/kit/replay-privacy"
import { LINK_BUTTON_CLASS, LoadFailureRow, type ScriptFailure } from "./gcp-parts"
import { type GcpConfigure, GcpCardMessage as Msg } from "./gcp-model"

type H = Html.H<Msg>

const COPY_ID = "configure-file"

export type FileCardOptions = Readonly<{
	name: string
	text: string | null
	failure: ScriptFailure | null
	/** The setup script embeds the connection's secret; a setup as code carries none. */
	secret: boolean
	/** With a prompt, copying it shows the coding-agent prompt in the file's place. */
	prompt?: string | null | undefined
	/** After the copy button. */
	children?: ReadonlyArray<View.Content<Msg>> | undefined
}>

const PromptButton = (h: H, configure: GcpConfigure, prompt: string | null) => {
	const isCopied = configure.isPromptShown && configure.promptCopied === true
	const button = Button(h, { size: "sm", variant: "outline", isDisabled: prompt === null }, [
		isCopied && Icon(h, "CheckIcon", { size: 12 }),
		isCopied ? "Prompt copied" : "Copy prompt for coding agent",
	])
	return prompt === null ? button : button.on("click", Msg.ClickedCopyPrompt({ prompt }))
}

/** The dashboard records itself with rrweb, which serializes plain text verbatim. */
const FileText = (
	h: H,
	shown: string,
	options: Readonly<{ expanded: boolean; promptShown: boolean; secret: boolean; name: string }>,
) =>
	h.div.class("relative").children(
		h.pre
			.attrs({
				tabindex: "0",
				role: "region",
				"aria-label": options.promptShown ? "The prompt for a coding agent" : options.name,
				class: cn(
					"overflow-x-auto p-3 font-mono text-xs/5 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
					// The prompt is prose; code keeps its lines.
					options.promptShown && "whitespace-pre-wrap",
					options.expanded ? "max-h-80 overflow-y-auto" : "max-h-32 overflow-y-hidden",
					options.secret && REPLAY_BLOCK_CLASS,
				),
			})
			.children(shown),
		!options.expanded &&
			h.div.attrs({
				"aria-hidden": "true",
				class: "pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-linear-to-t from-popover to-transparent",
			}),
	)

const footerText = (configure: GcpConfigure, name: string, secret: boolean): string => {
	if (!configure.isPromptShown)
		return secret
			? "Holds this connection's secret. Don't share or commit it."
			: "No secrets in this file. Safe to commit."
	const copied = configure.promptCopied
	const status =
		copied === false
			? "Couldn't copy: select the prompt and copy it."
			: copied === true
				? "Copied."
				: "Copying."
	return `${status} It ends with the full ${name}.`
}

const Footer = (
	h: H,
	configure: GcpConfigure,
	options: Readonly<{ name: string; secret: boolean; canExpand: boolean }>,
) =>
	HStack(h, {
		gap: "3",
		align: "center",
		className: "border-t px-3 py-1.5 text-xs/5 text-muted-foreground",
	}).children(
		HStack(h, {
			gap: "1.5",
			align: "center",
			shrink: true,
			grow: true,
			as: "span",
			className: "text-pretty",
		}).children(
			Icon(h, "LockIcon", { size: 12, className: "shrink-0" }),
			footerText(configure, options.name, options.secret),
		),
		configure.isPromptShown &&
			Button(h, { variant: "link", size: "xs", className: LINK_BUTTON_CLASS }, [
				`Back to ${options.name}`,
			]).on("click", Msg.ClickedPromptBack()),
		options.canExpand &&
			Button(h, { variant: "link", size: "xs", className: LINK_BUTTON_CLASS }, [
				configure.isScriptExpanded ? "Show less" : "Show all",
			])
				.attr("aria-expanded", configure.isScriptExpanded ? "true" : "false")
				.on("click", Msg.ClickedScriptExpand()),
	)

export const FileCard = (h: H, configure: GcpConfigure, options: FileCardOptions) => {
	const { name, text, failure, secret, prompt, children } = options
	const promptShown = configure.isPromptShown
	// Copy takes whatever is on screen.
	const visible = promptShown ? (prompt ?? null) : text
	const shown = visible === null ? null : Str.trimEnd(visible)
	const look = {
		label: promptShown ? "prompt" : name,
		idleLabel: secret ? "Copy script" : "Copy",
		variant: children === undefined ? "default" : "outline",
		size: "sm",
		keepsFillInk: children === undefined,
	} as const
	return h.div
		.class("overflow-clip rounded-md border")
		.children(
			HStack(h, { gap: "2", align: "center", wrap: true, className: stripClass("bar") }).children(
				Typography(h, { size: "xs", tone: "muted", mono: true }).children(
					promptShown ? "Prompt for a coding agent" : name,
					shown !== null &&
						!promptShown &&
						` · ${countLabel(Str.split("\n")(shown).length, "line")}`,
				),
				HStack(h, {
					gap: "2",
					align: "center",
					justify: "end",
					wrap: true,
					as: "span",
					className: "ml-auto",
				}).children(
					prompt !== undefined && PromptButton(h, configure, prompt),
					visible === null
						? CopyButtonView(h, { ...look, status: "idle" }).disabled(true)
						: CopyButton(h, { key: COPY_ID, props: { ...look, value: visible } }),
					...(children ?? []),
				),
			),
			failure !== null
				? h.div.class("p-3").children(LoadFailureRow(h, failure, Msg.ClickedScriptRetry()))
				: shown === null
					? h.div.class("p-3").children(Skeleton(h, { className: "h-26 w-full" }))
					: FileText(h, shown, { expanded: configure.isScriptExpanded, promptShown, secret, name }),
			Footer(h, configure, { name, secret, canExpand: shown !== null && failure === null }),
		)
}

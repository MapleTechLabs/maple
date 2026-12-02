// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Pieces every part of the Google Cloud card draws, as `view-gcp-parts` and `view-gcp-configure-parts`:
 * a command to copy, the Cloud Shell and copy-script buttons, the cleanup script block, and the
 * wizard's links, chips and footer note.
 */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { countLabel } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { CopyButton, CopyButtonView } from "@maple/views/kit/CopyButton"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { hstackClass } from "@maple/views/ui/stack"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr, String as Str } from "effect"
import { cloudShellUrl } from "../../../../page/infra-integrations/gcp/connector-state"
import { CodeBlock } from "../../../kit/CodeBlock"

type Children<M> = ReadonlyArray<View.Content<M> | string>

export const GCP_LINK = "underline underline-offset-2 hover:no-underline active:no-underline"
export const SMALL = "text-xs/5 text-pretty text-muted-foreground"
export const GCP_TITLE = "text-base/6 font-medium sm:text-sm/5"

/** A quiet link button in the xs muted type ("Read the script", "Show all"). */
export const LINK_BUTTON_CLASS = typographyClass({
	size: "xs",
	tone: "muted",
	weight: "normal",
	hoverTone: "foreground",
	className: "h-auto p-0",
})

/** A shell command to copy; too long for its line, it breaks between its words only. */
export const GcpCommand = <M>(h: Html.H<M>, key: string, command: string) =>
	HStack(h, {
		gap: "0.5",
		align: "start",
		inline: true,
		as: "span",
		className: "max-w-full align-top",
	}).children(
		InlineCode(h, { className: "min-w-0" }).children(
			...Arr.flatMap(Str.split(" ")(command), (word, index) => [
				...(index === 0 ? [] : [" "]),
				h.span.class("whitespace-nowrap").children(word),
			]),
		),
		CopyButton(h, {
			key,
			props: { value: command, label: "command", iconSize: 12, className: "size-5" },
		}),
	)

export const OpenCloudShellButton = <M>(
	h: Html.H<M>,
	projectId: string,
	variant: "default" | "outline" = "outline",
) =>
	LinkButton(h, { size: "sm", variant, href: cloudShellUrl(projectId) }, [
		"Open Cloud Shell",
		Icon(h, "ExternalLinkIcon"),
	]).attrs({ target: "_blank", rel: "noreferrer" })

/** Copies a script; disabled until it has loaded. */
export const CopyScriptButton = <M>(h: Html.H<M>, key: string, script: string | null, label: string) => {
	const look = { label, idleLabel: `Copy ${label}`, variant: "default", keepsFillInk: true } as const
	return script === null
		? CopyButtonView(h, { ...look, status: "idle" }).disabled(true)
		: CopyButton(h, { key, props: { ...look, value: script } })
}

export type ScriptFailure = Readonly<{ message: string; isRetrying: boolean }>

/** Why a file could not be loaded, and the way to load it again. */
export const LoadFailureRow = <M>(h: Html.H<M>, failure: ScriptFailure, onRetry: M) =>
	HStack(h, { gap: "2", wrap: true }).children(
		Typography(h, { size: "xs", tone: "destructive", as: "p" })
			.attr("role", "alert")
			.children(failure.message),
		Button(h, { size: "sm", variant: "outline", isLoading: failure.isRetrying }, ["Try again"]).on(
			"click",
			onRetry,
		),
	)

/** The cleanup script: Copy, read on request; `leading` are the buttons before the copy button. */
export const ScriptBlock = <M>(
	h: Html.H<M>,
	options: Readonly<{
		copyKey: string
		script: string | null
		label: string
		failure: ScriptFailure | null
		isShown: boolean
		onToggle: M
		onRetry: M
	}>,
	leading: ReadonlyArray<View.Content<M>>,
) => {
	const text = options.script === null ? null : Str.trimEnd(options.script)
	return VStack(h, { gap: "2" }).children(
		HStack(h, { wrap: true, className: "gap-x-3 gap-y-2" }).children(
			...leading,
			CopyScriptButton(h, options.copyKey, options.script, options.label),
			Button(h, { variant: "link", size: "xs", className: cn(LINK_BUTTON_CLASS, GCP_LINK) }, [
				options.isShown ? "Hide the script" : "Read the script",
			])
				.attr("aria-expanded", options.isShown ? "true" : "false")
				.on("click", options.onToggle),
		),
		options.failure !== null && LoadFailureRow(h, options.failure, options.onRetry),
		h.p
			.class(cn(SMALL, hstackClass({ gap: "1.5", align: "start" })))
			.children(
				Icon(h, "LockIcon", { size: 12, className: "mt-1 shrink-0" }),
				"Holds this connection's secret. Don't share or commit it.",
			),
		options.isShown &&
			options.failure === null &&
			(text === null
				? Skeleton(h, { className: "mt-1 h-72 w-full" })
				: CodeBlock(h, {
						code: text,
						language: "Bash",
						lang: "bash",
						secret: true,
						scrollLabel: `The ${options.label}`,
						className: "mt-1",
						bodyClassName: "max-h-80 overflow-y-auto",
						actions: [
							Typography(h, { size: "2xs", tone: "muted" }).children(
								countLabel(Str.split("\n")(text).length, "line"),
							),
						],
					})),
	)
}

/** A named link stays on one line; the icon never wraps away from the last word. */
export const ExternalLink = <M>(h: Html.H<M>, href: string, text: string) =>
	h.a
		.attrs({
			href,
			target: "_blank",
			rel: "noreferrer",
			class: cn(GCP_LINK, text !== href && "whitespace-nowrap"),
		})
		.children(
			text,
			h.span
				.class("whitespace-nowrap")
				.children(
					"⁠",
					Icon(h, "ExternalLinkIcon", { size: 12, className: "ml-1 inline align-[-1px]" }),
				),
		)

/** An identifier inside a sentence: mono without a chip. */
export const Mono = <M>(h: Html.H<M>, text: string) =>
	Typography(h, { tone: "foreground", mono: true, className: "whitespace-nowrap" }).children(text)

export const Chip = <M>(h: Html.H<M>, children: Children<M>) =>
	HStack(h, {
		gap: "1.5",
		align: "center",
		inline: true,
		as: "span",
		className: "rounded-md border border-border-subtle bg-surface-sunken px-2 py-0.5 text-xs/5",
	}).children(...children)

/** One short line at the footer's start: why the action waits, or what closing leaves behind. */
export const FooterNote = <M>(h: Html.H<M>, children: Children<M>) =>
	h.p
		.class("font-prose text-xs/5 text-pretty text-muted-foreground sm:mr-auto sm:self-center")
		.children(...children)

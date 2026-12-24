/** The box that says what happens now, whose turn it is and what to do about it. */
import type { V2Migration } from "@maple/domain/http/v2"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { Meter } from "@maple/views/kit/Meter"
import { Panel } from "@maple/views/kit/Panel"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, String as Str } from "effect"
import { REPLAY_BLOCK_CLASS } from "../../kit/replay-privacy"
import type { PageState } from "./def"
import { FIRST_STEP, openPrompt, stepProgress } from "./derive"
import { HELP_LINKS } from "./help"
import { MigrationMessage } from "./messages"
import { CODE_NOTE, COPY_REFUSED, maskedPrompt } from "./prompt"
import {
	ChangeButton,
	CopyPromptButton,
	ExplainedRow,
	type H,
	type Part,
	RowList,
	TurnOnAlertsButton,
} from "./view-parts"
import { type NowAction, type NowText, nowText, STOPPED_TURN, TURN } from "./words"

/** Beside the text on a wide page, under it on a phone. */
const SECTION = "px-4 py-4 @2xl/page:px-4.5"

type Look = Readonly<{ variant: "default" | "outline" | "ghost"; size?: "sm" | "default" | undefined }>

const ActionButton = (h: H, state: PageState, action: NowAction, { variant, size }: Look): Part => {
	switch (action._tag) {
		case "Copy":
			return CopyPromptButton(h, state, {
				source: "now",
				label: action.label,
				onCopy: MigrationMessage.ClickedCopy({ source: "now", sentence: action.sentence }),
				variant,
				size,
			})
		case "Link": {
			const link = LinkButton(h, { href: action.href, variant, size: size ?? "default" }, [
				action.isExternal && Icon(h, "ExternalLinkIcon"),
				action.label,
			])
			return action.isExternal ? link.attrs({ target: "_blank", rel: "noopener noreferrer" }) : link
		}
		case "SkipTool":
			return ChangeButton(h, state, {
				label: action.label,
				kind: "skip_tool",
				message: MigrationMessage.AskedConfirm({
					confirm: { _tag: "SkipTool", tool: action.tool, name: action.name },
				}),
				variant,
			})
		case "SkipService":
			return ChangeButton(h, state, {
				label: action.label,
				kind: "skip_service",
				message: MigrationMessage.AskedConfirm({
					confirm: { _tag: "SkipService", service: action.service },
				}),
				variant,
			})
		case "MarkMerged":
			return ChangeButton(h, state, {
				label: action.label,
				kind: "merged",
				message: MigrationMessage.ClickedChange({
					kind: "merged",
					change: { pull_request_merged: action.url },
				}),
				variant,
				size,
			})
		case "Resume":
			return ChangeButton(h, state, {
				label: action.label,
				kind: "resume",
				message: MigrationMessage.ClickedChange({ kind: "resume", change: { import: "resume" } }),
				variant,
			})
		case "Finish":
			return ChangeButton(h, state, {
				label: action.label,
				kind: "finish",
				message: MigrationMessage.ClickedChange({ kind: "finish", change: { end: "finish" } }),
				variant,
			})
		case "TurnOnAlerts":
			return TurnOnAlertsButton(h, state, action.itemIds)
		case "ReviewAlerts":
			return Button(h, { variant }, [action.label]).on("click", MigrationMessage.OpenedAlerts())
	}
}

const PromptText = (h: H, prompt: string) =>
	VStack(h, { gap: "0.5" }).children(
		Arr.map(Str.split("\n")(prompt), (line) =>
			Typography(h, {
				as: "p",
				size: "ui",
				mono: true,
				className: "break-words leading-relaxed",
			}).children(line),
		),
	)

/** The prompt as it will be copied. The real code shows only where the browser refused the clipboard. */
const PromptPreview = (h: H, prompt: string | null, text: NowText) => {
	if (prompt !== null)
		return VStack(h, { gap: "2", className: SECTION }).children(
			Typography(h, { size: "xs", tone: "warning" }).children(COPY_REFUSED),
			h.div.class(cn(REPLAY_BLOCK_CLASS, "select-all")).children(PromptText(h, prompt)),
		)
	if (text.main?._tag !== "Copy") return null
	return VStack(h, { gap: "2.5", className: SECTION }).children(
		PromptText(h, maskedPrompt(text.main.sentence)),
		Typography(h, { size: "xs", tone: "muted" }).children(CODE_NOTE),
	)
}

const HelpLine = (h: H) =>
	HStack(h, { gap: "3", wrap: true, className: "px-4 py-2.5 @2xl/page:px-4.5" }).children(
		Typography(h, { size: "xs", tone: "muted" }).children("Reach out to us"),
		Arr.map(HELP_LINKS, (link) =>
			TextLink(h, { href: link.href, size: "xs", tone: "foreground" })
				.attrs({ target: "_blank", rel: "noopener noreferrer" })
				.children(Icon(h, link.icon, { size: 14 }), link.label),
		),
	)

export const NowBox = (h: H, state: PageState, migration: V2Migration | null) => {
	const next = migration?.next_step ?? FIRST_STEP
	const text = nowText(next.code, migration, state.clock)
	const turn = next.code === "stopped" ? STOPPED_TURN : TURN[next.turn]
	const edge = next.turn === "person" ? "live" : next.turn === "problem" ? "warn" : "default"
	const progress = migration === null ? null : stepProgress(migration)
	// Several things to do: the first one has the button of the page.
	const rows = Arr.map(text.rows, (row, index) =>
		ExplainedRow(h, {
			...row,
			iconClass: index === 0 ? "text-primary" : undefined,
			trailing: HStack(h, { gap: "2", wrap: true }).children(
				row.other !== undefined &&
					ActionButton(h, state, row.other, { variant: "ghost", size: "sm" }),
				ActionButton(h, state, row.action, {
					variant: index === 0 ? "default" : "outline",
					size: "sm",
				}),
			),
		}),
	)
	return Panel(h, { edge, divided: true })
		.attr("aria-label", "What happens now")
		.children(
			h.div
				.class(
					cn(
						SECTION,
						"flex flex-col gap-3.5 @2xl/page:flex-row @2xl/page:items-center @2xl/page:gap-6",
						edge === "live" && "bg-primary-a1",
						edge === "warn" && "bg-severity-warn-a1",
					),
				)
				.children(
					VStack(h, { gap: "1", grow: true, shrink: true })
						.attrs({ role: "status", "aria-live": "polite" })
						.children(
							HStack(h, { gap: "1.5", wrap: true }).children(
								turn.icon === "LoaderIcon"
									? Spinner(h, `shrink-0 ${TONE_TEXT[turn.tone]}`, 14)
									: Icon(h, turn.icon, {
											size: 14,
											className: `shrink-0 ${TONE_TEXT[turn.tone]}`,
										}),
								Typography(h, {
									size: "xs",
									weight: "medium",
									statusTone: turn.tone,
								}).children(turn.label),
								text.note !== null &&
									Typography(h, { size: "xs", tone: "muted" }).children(text.note),
							),
							Heading(h, {
								level: 2,
								variant: "card",
								className: "text-balance break-words",
							}).children(text.title),
							text.detail !== null &&
								Typography(h, {
									as: "p",
									size: "ui",
									tone: "muted",
									className: "text-pretty",
								}).children(text.detail),
						),
					(text.main !== null || text.others.length > 0) &&
						HStack(h, {
							gap: "2",
							wrap: true,
							// Under the text on a phone, the main button comes first.
							className: "shrink-0 @max-2xl/page:flex-wrap-reverse",
						}).children(
							...Arr.map(text.others, (other) =>
								ActionButton(h, state, other, { variant: "ghost" }),
							),
							text.main !== null && ActionButton(h, state, text.main, { variant: "default" }),
						),
				),
			rows.length > 0 && RowList(h, rows),
			PromptPreview(h, openPrompt(state.model, migration), text),
			text.offersHelp && HelpLine(h),
			progress !== null &&
				// The bar is the box's lower edge, so it takes no rule above it.
				h.div
					.class("border-0")
					.children(
						Meter(h, { value: progress, tone: "done", label: "Progress", corners: "hairline" }),
					),
		)
}

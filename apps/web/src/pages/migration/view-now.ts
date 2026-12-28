/** The box that says what happens now, whose turn it is and what to do about it. */
import type { V2Migration } from "@maple/domain/http/v2"
import type { Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { LinkButton } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Heading } from "@maple/views/kit/Heading"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { Meter } from "@maple/views/kit/Meter"
import { Panel } from "@maple/views/kit/Panel"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option, String as Str } from "effect"
import { REPLAY_BLOCK_CLASS } from "../../kit/replay-privacy"
import type { PageState } from "./def"
import { openPrompt, stepProgress } from "./derive"
import { HELP_LINKS } from "./help"
import { MigrationMessage } from "./messages"
import { COPY_REFUSED, maskedPrompt } from "./prompt"
import {
	ChangeButton,
	CopyPromptButton,
	type H,
	LineRow,
	type Part,
	RowList,
	TurnOnAlertsButton,
} from "./view-parts"
import { type NowAction, type NowRow, nowText, turnOf } from "./words"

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
				about: action.service,
				kind: "skip_service",
				message: MigrationMessage.AskedConfirm({
					confirm: { _tag: "SkipService", service: action.service },
				}),
				variant,
				size,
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
		case "Continue":
			return ChangeButton(h, state, {
				label: action.label,
				kind: "continue",
				message: MigrationMessage.ClickedChange({
					kind: "continue",
					change: { continue_to_history: true },
				}),
				variant,
			})
		case "Start":
			return ChangeButton(h, state, {
				label: action.label,
				kind: "start",
				message: MigrationMessage.ClickedChange({ kind: "start", change: { import: "start" } }),
				variant,
			})
		case "Resume":
			return ChangeButton(h, state, {
				label: action.label,
				kind: "resume",
				message: MigrationMessage.ClickedChange({ kind: "resume", change: { import: "resume" } }),
				variant,
			})
		case "FinishReview":
			return ChangeButton(h, state, {
				label: action.label,
				kind: "review",
				message: MigrationMessage.ClickedChange({ kind: "review", change: { finish_review: true } }),
				variant,
			})
		case "TurnOnAlerts":
			return TurnOnAlertsButton(h, state, action.itemIds)
		case "LeaveAlertsOff":
			return ChangeButton(h, state, {
				label: action.label,
				kind: "enable_alerts",
				message: MigrationMessage.ClickedTurnOnAlerts({ itemIds: [] }),
				permission: "alerts:manage",
				variant,
			})
	}
}

/** The first line asks for the move; the others are for the agent. */
const PromptText = (h: H, prompt: string) =>
	h.div.children(
		Arr.map(Str.split("\n")(prompt), (line, index) =>
			Typography(h, {
				as: "p",
				size: "ui",
				mono: true,
				tone: index === 0 ? "foreground" : "muted",
				className: "break-words leading-relaxed",
			}).children(line),
		),
	)

/** The prompt as it will be copied. The real code shows only where the browser refused the clipboard. */
export const PromptPreview = (h: H, prompt: string | null, sentence: string | null) => {
	if (prompt !== null)
		return VStack(h, { gap: "2", className: SECTION }).children(
			Typography(h, { size: "xs", tone: "warning" }).children(COPY_REFUSED),
			h.div.class(cn(REPLAY_BLOCK_CLASS, "select-all")).children(PromptText(h, prompt)),
		)
	return sentence === null ? null : h.div.class(SECTION).children(PromptText(h, maskedPrompt(sentence)))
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

const NowLine = (h: H, state: PageState, row: NowRow, isFirst: boolean) =>
	LineRow(h, {
		title: row.title,
		detail: row.detail,
		trailing: HStack(h, { gap: "2", wrap: true }).children(
			row.other !== undefined && ActionButton(h, state, row.other, { variant: "ghost", size: "sm" }),
			row.action !== undefined &&
				ActionButton(h, state, row.action, { variant: isFirst ? "default" : "outline", size: "sm" }),
			row.done !== undefined && Badge(h, { variant: "ok" }).children(row.done),
		),
	})

type BoxHeadOptions = Readonly<{
	/** The state in a word, with its color and icon. */
	label: string
	tone: Tone
	icon: IconName
	/** After the state. */
	note: string | null
	title: string
	detail: string | null
	actions: ReadonlyArray<Part | false>
	className?: string | undefined
}>

/** The top of a step's box: its state, what it says and what to press. */
export const BoxHead = (h: H, options: BoxHeadOptions) => {
	const { label, tone, icon, note, title, detail, actions, className } = options
	return h.div
		.class(
			cn(
				SECTION,
				"flex flex-col gap-3.5 @2xl/page:flex-row @2xl/page:items-center @2xl/page:gap-6",
				className,
			),
		)
		.children(
			VStack(h, { gap: "1", grow: true, shrink: true })
				.attrs({ role: "status", "aria-live": "polite" })
				.children(
					// The title leads; where it stands is a badge beside it.
					HStack(h, { gap: "2", wrap: true }).children(
						Heading(h, {
							level: 2,
							variant: "card",
							className: "text-balance break-words",
						}).children(title),
						Badge(h, { variant: tone === "neutral" ? "muted" : tone }).children(
							icon === "LoaderIcon" ? Spinner(h, "shrink-0", 12) : Icon(h, icon, { size: 12 }),
							label,
						),
						note !== null && Typography(h, { size: "xs", tone: "muted" }).children(note),
					),
					detail !== null &&
						Typography(h, {
							as: "p",
							size: "ui",
							tone: "muted",
							className: "text-pretty",
						}).children(detail),
				),
			actions.length > 0 &&
				HStack(h, {
					gap: "2",
					wrap: true,
					// Under the text on a phone, the main button comes first.
					className: "shrink-0 @max-2xl/page:flex-wrap-reverse",
				}).children(...actions),
		)
}

/** `body`: what the step is about, in the same box. `detail`: more exact words than the step's own. */
export const NowBox = (
	h: H,
	state: PageState,
	migration: V2Migration,
	body: Part | false | null,
	detail: string | null,
) => {
	const next = migration.next_step
	const text = nowText(next.code, migration, state.clock)
	const turn = turnOf(next)
	const edge = turn.tone === "live" ? "live" : turn.tone === "warn" ? "warn" : "default"
	const progress = stepProgress(migration)
	// Several things to do: the first one has the button of the page, unless the box has one itself.
	const first =
		text.main === null ? Arr.findFirstIndex(text.rows, (row) => row.action !== undefined) : Option.none()
	return Panel(h, { edge, divided: true })
		.attr("aria-label", "What happens now")
		.children(
			BoxHead(h, {
				...turn,
				note: text.note,
				title: text.title,
				detail: detail ?? text.detail,
				className: cn(edge === "live" && "bg-primary-a1", edge === "warn" && "bg-severity-warn-a1"),
				actions:
					text.main === null && text.others.length === 0
						? []
						: [
								...Arr.map(text.others, (other) =>
									ActionButton(h, state, other, { variant: "ghost" }),
								),
								text.main !== null &&
									ActionButton(h, state, text.main, { variant: "default" }),
							],
			}),
			text.rows.length > 0 &&
				RowList(
					h,
					Arr.map(text.rows, (row, index) => NowLine(h, state, row, Option.contains(first, index))),
				),
			body,
			PromptPreview(
				h,
				openPrompt(state.model, migration),
				text.main?._tag === "Copy" ? text.main.sentence : null,
			),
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

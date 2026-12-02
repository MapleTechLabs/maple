// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { ErrorIssueDetailResponse } from "@maple/domain/http"
import { TONE_SOFT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import { CopyButton } from "@maple/views/kit/CopyButton"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { HoverCard, HoverCardPortal } from "@maple/views/kit/HoverCard"
import type { IconName } from "@maple/views/kit/Icon"
import { stripClass } from "@maple/views/ui/rule"
import { docsUrl } from "../../../page/kit/docs"
import {
	type ContextItem,
	contextSetupPrompt,
	type MissingContext,
	missingContextItems,
	missingContextLine,
} from "../../../page/errors/kit/context-setup-prompt"
import type { IssueMessage } from "./messages"
import { occurrenceColumnsOf } from "./view-tables"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { hstackClass } from "@maple/views/ui/stack"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<IssueMessage>

/** The setup card's id on the occurrences table's foot. */
const SETUP_CARD_ID = "issue-setup-card"

/** What no sample in the window carries; nothing to say with no samples. */
export const missingContextOf = (detail: ErrorIssueDetailResponse): MissingContext | null => {
	if (detail.sampleTraces.length === 0) return null
	const columns = occurrenceColumnsOf(detail.sampleTraces)
	return columns.release && columns.user ? null : { release: !columns.release, user: !columns.user }
}

const ITEM_LOOK = {
	release: { glyph: "TagIcon", tone: TONE_SOFT.live },
	user: { glyph: "UserIcon", tone: TONE_SOFT.done },
} satisfies Record<ContextItem["key"], { glyph: IconName; tone: string }>

/** One missing attribute: its mark, what it adds, and exactly what to set and where. */
const itemRow = (h: H, item: ContextItem) =>
	HStack(h, { gap: "3", align: "start", className: cn(stripClass("block"), "px-4 py-3") }).children(
		HStack(h, {
			align: "center",
			justify: "center",
			as: "span",
			className: cn("size-7 shrink-0 rounded-md", ITEM_LOOK[item.key].tone),
		})
			.attr("aria-hidden", "true")
			.children(Icon(h, ITEM_LOOK[item.key].glyph, { size: 14 })),
		VStack(h, { gap: "1", shrink: true, className: "min-w-0" }).children(
			HStack(h, { gap: "2", align: "center" }).children(
				Typography(h, { size: "sm", tone: "foreground", weight: "medium" }).children(item.title),
				Badge(h, { variant: "warn" }).children("Not set"),
			),
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(item.gain),
			Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(
				"Set ",
				InlineCode(h, { variant: "chip", size: "2xs", tone: "foreground" }).children(item.attribute),
				` ${item.where}.`,
			),
		),
	)

const cardContent = (h: H, missing: MissingContext): ReadonlyArray<View.Content<IssueMessage>> => [
	VStack(h, { gap: "0.5", className: "px-4 pt-3 pb-2.5" }).children(
		Typography(h, { size: "sm", tone: "foreground", weight: "medium" }).children(
			"Give every error more context",
		),
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
			"Set these in your OpenTelemetry setup. New errors carry them right away.",
		),
	),
	...Arr.map(missingContextItems(missing), (item) => itemRow(h, item)),
	HStack(h, { gap: "1.5", align: "center", className: cn(stripClass("block"), "px-4 py-2.5") }).children(
		Icon(h, "SparkleIcon", { size: 12, className: "shrink-0 text-primary" }),
		Typography(h, { size: "2xs", tone: "muted" }).children(
			"Copy setup prompt hands this to your coding agent.",
		),
	),
]

/**
 * The occurrences table's foot when its errors carry no release or no user: what adding them gets
 * you, a card that explains each one, a prompt that has a coding agent add them, and the docs.
 */
export const OccurrenceSetupFoot = (
	h: H,
	detail: ErrorIssueDetailResponse,
): ReadonlyArray<View.Content<IssueMessage>> => {
	const missing = missingContextOf(detail)
	if (missing === null) return []
	const card = HoverCard(h, {
		key: SETUP_CARD_ID,
		props: { id: SETUP_CARD_ID, openDelayMs: 150, side: "top", align: "start", sideOffset: 6 },
		view: (hoverCard) =>
			HStack(h, { gap: "1", align: "center", as: "span", className: "shrink-0" }).children(
				hoverCard
					.trigger(
						h.span.attrs({
							class: hstackClass({
								gap: "1",
								align: "center",
								inline: true,
								className:
									"cursor-help text-xs text-muted-foreground underline decoration-dotted underline-offset-2 hover:text-foreground active:text-foreground",
							}),
							tabindex: "0",
						}),
					)
					.children(Icon(h, "CircleInfoIcon", { size: 12 }), "How to set it up"),
				HoverCardPortal(h, hoverCard, "w-80 p-0")?.children(cardContent(h, missing)),
			),
	})
	return [
		HStack(h, {
			gap: "3",
			align: "center",
			justify: "between",
			wrap: true,
			className: stripClass("foot"),
		}).children(
			HStack(h, { gap: "2", align: "center", wrap: true, shrink: true, className: "min-w-0" }).children(
				HStack(h, {
					align: "center",
					justify: "center",
					as: "span",
					className: cn("size-5 shrink-0 rounded-sm", TONE_SOFT.live),
				})
					.attr("aria-hidden", "true")
					.children(Icon(h, "SparkleIcon", { size: 11 })),
				Typography(h, { size: "xs", tone: "foreground", weight: "medium" }).children(
					missingContextLine(missing),
				),
				card,
			),
			HStack(h, { gap: "3", align: "center", className: "shrink-0" }).children(
				DocsLink(h, docsUrl(missing.user ? "identifyingUsers" : "instrumentation"), "Docs"),
				CopyButton(h, {
					key: "issue-setup-prompt-copy",
					props: {
						value: contextSetupPrompt(detail.issue.serviceName, missing),
						label: "setup prompt",
						idleLabel: "Copy setup prompt",
						copiedLabel: "Copied",
						variant: "outline",
						size: "xs",
					},
				}),
			),
		),
	]
}

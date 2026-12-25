/** The recommendation page's view: the issue's sentence, what changes, the fix, and the rail. */
import type { V2Recommendation } from "@maple/domain/http/v2"
import type * as Policy from "@maple/domain/policy"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatNumber } from "@maple/ui/lib/format"
import { Badge } from "@maple/views/kit/Display"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { CopyButton } from "@maple/views/kit/CopyButton"
import { DetailRailGroup, DetailRailRow } from "@maple/views/kit/DetailRail"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Panel } from "@maple/views/kit/Panel"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr } from "effect"
import { RECOMMENDATION_KIND_LABEL, RECOMMENDATION_STATUS_LABEL } from "../../kit/recommendations"
import { ingestionHref } from "../settings/ingest-rule/hrefs"
import { DetailTitle } from "../../kit/DetailHeader"
import { GatedControl } from "../../kit/GatedControl"
import { RelativeTime } from "../../kit/RelativeTime"
import { SectionHeading } from "../../kit/SectionHeading"
import { RecommendationMessage } from "./messages"

type H = Html.H<RecommendationMessage>

type BusyAction = "apply" | "dismiss" | "reopen" | null

/** What the loaded page reads: the issue, the viewer's grants, the write in flight and the clock. */
type Loaded = Readonly<{
	issue: V2Recommendation
	grants: ReadonlyArray<Policy.Permission>
	busy: BusyAction
	nowMs: number | null
	timeZone: string
}>

export const INGESTION_HREF = ingestionHref()

const KIND_BADGE = {
	rename: { label: RECOMMENDATION_KIND_LABEL.rename, variant: "ok" },
	"double-emission": { label: RECOMMENDATION_KIND_LABEL["double-emission"], variant: "warn" },
	naming: { label: RECOMMENDATION_KIND_LABEL.naming, variant: "info" },
} as const

const STATUS_BADGE = {
	open: { label: RECOMMENDATION_STATUS_LABEL.open, variant: "outline" },
	dismissed: { label: RECOMMENDATION_STATUS_LABEL.dismissed, variant: "secondary" },
	applied: { label: RECOMMENDATION_STATUS_LABEL.applied, variant: "ok" },
	resolved: { label: RECOMMENDATION_STATUS_LABEL.resolved, variant: "done" },
} as const

const MODE = {
	auto: {
		label: "Auto-apply",
		icon: "BoltIcon",
		variant: "live-outline",
		textTone: "live",
		title: "Maple can apply this for you. Apply creates the ingest mapping.",
	},
	manual: {
		label: "Manual fix",
		icon: "CodeIcon",
		variant: "outline",
		textTone: "neutral",
		title: "Fix this in your SDK. An ingest mapping can't resolve it.",
	},
} as const

const isApplyable = (issue: V2Recommendation) => issue.kind === "rename" && Boolean(issue.canonical_key)
const isLive = (issue: V2Recommendation) => issue.status === "applied" || issue.status === "resolved"

const Code = (h: H, value: string | null) => InlineCode(h, { variant: "plain" }).children(value ?? "")

/** The recommendation as a sentence with mono-styled keys. */
const RecSentence = (
	h: H,
	issue: V2Recommendation,
): ReadonlyArray<View.Content<RecommendationMessage> | string> =>
	issue.kind === "double-emission"
		? [
				Typography(h, { tone: "foreground", weight: "medium" }).children("Standardize on"),
				" ",
				Code(h, issue.canonical_key),
				Typography(h, { tone: "muted" }).children(". Spans also emit "),
				Code(h, issue.source_key),
			]
		: issue.kind === "naming"
			? [
					Typography(h, { tone: "foreground", weight: "medium" }).children(
						"Rename non-conforming key",
					),
					" ",
					Code(h, issue.source_key),
				]
			: [
					Typography(h, { tone: "foreground", weight: "medium" }).children("Rename"),
					" ",
					Code(h, issue.source_key),
					" ",
					Typography(h, { tone: "muted" }).children("→"),
					" ",
					Code(h, issue.canonical_key),
				]

const recTitleText = (issue: V2Recommendation): string =>
	issue.kind === "double-emission"
		? `Standardize on ${issue.canonical_key}, spans also emit ${issue.source_key}`
		: issue.kind === "naming"
			? `Rename non-conforming key ${issue.source_key}`
			: `Rename ${issue.source_key} → ${issue.canonical_key}`

const Row = <const C extends View.Children<RecommendationMessage>>(
	h: H,
	label: string,
	children: C,
	title?: string,
) => DetailRailRow(h, { label, labelWidth: "64px", title }).children(children)

/** Only a rename can be mapped at ingest; the other kinds are fixed in the SDK. */
const resolvesOf = (issue: V2Recommendation) => [
	`${issue.source_key} stops appearing on your spans`,
	...(isApplyable(issue) ? ["an ingest mapping covers the key", "you apply the rename"] : []),
]

const ActionGroup = (h: H, page: Loaded) => {
	const { issue } = page
	if (isLive(issue))
		return VStack(h, { gap: "3" }).children(
			h.p
				.class("flex items-center gap-2 text-sm text-severity-info")
				.children(
					Icon(h, "CircleCheckIcon", { size: 14 }),
					issue.status === "resolved" ? "Resolved" : "Mapping is active",
				),
			LinkButton(h, { variant: "outline", size: "sm", className: "w-full", href: INGESTION_HREF }, [
				"Manage mappings",
			]),
		)
	if (issue.status === "dismissed")
		return VStack(h, { gap: "2" }).children(
			GatedControl(
				h,
				page,
				"recommendations:triage",
				(isDisabled) =>
					Button(
						h,
						{
							variant: "outline",
							size: "sm",
							className: "w-full",
							isDisabled,
							isLoading: page.busy === "reopen",
						},
						[Icon(h, "ArrowRotateAnticlockwiseIcon"), "Reopen recommendation"],
					).on("click", RecommendationMessage.ClickedReopen()),
				{ className: "w-full" },
			),
			Typography(h, { size: "xs", tone: "muted", as: "p", className: "leading-relaxed" }).children(
				"Stays dismissed, even while the key is still emitted, until you reopen it.",
			),
		)
	return VStack(h, { gap: "2" }).children(
		isApplyable(issue)
			? GatedControl(
					h,
					page,
					"attribute_mappings:manage",
					(isDisabled) =>
						Button(h, { className: "w-full", isDisabled, isLoading: page.busy === "apply" }, [
							Icon(h, "BoltIcon"),
							"Apply mapping",
						]).on("click", RecommendationMessage.ClickedApply()),
					{ className: "w-full" },
				)
			: Typography(h, { size: "xs", tone: "muted", as: "p", className: "leading-relaxed" }).children(
					"This one is a manual fix: rename the attribute at your SDK. Maple can't apply it for you.",
				),
		GatedControl(
			h,
			page,
			"recommendations:triage",
			(isDisabled) =>
				Button(
					h,
					{
						variant: "outline",
						className: "w-full",
						isDisabled,
						isLoading: page.busy === "dismiss",
					},
					[Icon(h, "XmarkIcon"), "Dismiss recommendation"],
				).on("click", RecommendationMessage.ClickedDismiss()),
			{ className: "w-full" },
		),
	)
}

export const Sidebar = (h: H, page: Loaded) => {
	const { issue } = page
	const kindBadge = KIND_BADGE[issue.kind]
	const mode = issue.kind === "rename" ? MODE.auto : MODE.manual
	const status = STATUS_BADGE[issue.status]
	return VStack(h).children(
		DetailRailGroup(h, "Details").children(
			Row(h, "Status", [Badge(h, { variant: status.variant }).children(status.label)]),
			Row(h, "Type", [Badge(h, { variant: kindBadge.variant }).children(kindBadge.label)]),
			Row(h, "Fix", [
				Badge(h, { variant: mode.variant, textTone: mode.textTone })
					.attr("title", mode.title)
					.children(Icon(h, mode.icon, { size: 12 }), mode.label),
			]),
			Row(h, "Spans", [
				Typography(h, { tone: "foreground", numeric: true }).children(
					formatNumber(issue.usage_count),
				),
			]),
			Row(h, "Opened", [
				// Until the clock is read there is no "now" to measure from.
				page.nowMs === null
					? Skeleton(h, { as: "span", className: "h-3 w-14" })
					: RelativeTime(h, {
							value: issue.opened_at,
							nowMs: page.nowMs,
							timeZone: page.timeZone,
							className: typographyClass({ tone: "muted", numeric: true }),
						}),
			]),
			Row(
				h,
				"Key",
				[
					h.code
						.class(typographyClass({ size: "xs", tone: "muted", mono: true, truncate: true }))
						.children(issue.source_key),
				],
				issue.source_key,
			),
		),
		DetailRailGroup(h, "How this resolves").children(
			VStack(h, {
				gap: "1.5",
				as: "ul",
				className: "text-xs leading-relaxed text-muted-foreground",
			}).children(
				Arr.map(resolvesOf(issue), (line) =>
					HStack(h, { gap: "2", align: "stretch", as: "li" }).children(
						h.span
							.attrs({ "aria-hidden": "true", class: "select-none text-foreground-faint" })
							.children("·"),
						h.span(line),
					),
				),
			),
		),
		DetailRailGroup(h, "Action").children(ActionGroup(h, page)),
	)
}

export const TitleContent = (h: H, issue: V2Recommendation) => {
	const status = STATUS_BADGE[issue.status]
	return DetailTitle(h, {
		kind: ["Recommendation"],
		title: RecSentence(h, issue),
		titleText: recTitleText(issue),
		meta: [Badge(h, { variant: status.variant, size: "lg" }).children(status.label)],
	})
}

const Summary = (h: H, issue: V2Recommendation) =>
	Typography(h, { size: "base", tone: "soft", as: "p", className: "leading-relaxed" }).children(
		issue.kind === "double-emission"
			? [
					"Your spans emit both ",
					Code(h, issue.source_key),
					" and",
					" ",
					Code(h, issue.canonical_key),
					". Standardize on",
					" ",
					Code(h, issue.canonical_key),
					" in your SDK. An ingest mapping can't merge them because the canonical key already exists on your spans.",
				]
			: issue.kind === "naming"
				? [
						Code(h, issue.source_key),
						" doesn't follow OpenTelemetry's lowercase ",
						Code(h, "dotted.snake_case"),
						" convention. Rename it where your spans are created so it conforms to the semantic conventions.",
					]
				: [
						Code(h, issue.source_key),
						" is a deprecated or non-conforming OpenTelemetry attribute key. Maple can rewrite it to",
						" ",
						Code(h, issue.canonical_key),
						" at ingest time so newly ingested spans use the current semantic-convention name.",
					],
	)

const LABELS = {
	rename: { from: "Deprecated key on your spans today", to: "Canonical key Maple will write" },
	"double-emission": { from: "Deprecated key, still emitted", to: "Canonical key, already present" },
	naming: { from: "Non-conforming key", to: "" },
} as const

const ChangeBreakdown = (h: H, issue: V2Recommendation) => {
	const labels = LABELS[issue.kind]
	const note =
		issue.kind === "double-emission"
			? "Both keys are already on your spans, so an ingest mapping can't merge them. Standardize on the canonical key in your SDK."
			: issue.kind === "naming"
				? "No confident canonical target. Rename this attribute in your SDK."
				: null
	return h.section(
		SectionHeading(h, { title: "What changes", variant: "eyebrow" }),
		Panel(h).children(
			HStack(h, { gap: "3", align: "start", className: "px-4 py-3" }).children(
				Icon(h, "CircleXmarkIcon", {
					size: 16,
					className: typographyClass({ tone: "muted", className: "mt-0.5 shrink-0" }),
				}),
				h.div
					.class("min-w-0 flex-1")
					.children(
						Typography(h, { size: "xs", tone: "muted", as: "p" }).children(labels.from),
						h.code
							.class(
								"font-mono text-sm break-all text-foreground line-through decoration-muted-foreground/40",
							)
							.children(issue.source_key),
					),
				h.span
					.class("shrink-0 pt-0.5 text-xs tabular-nums text-muted-foreground")
					.children(formatNumber(issue.usage_count), " spans · 24h"),
			),
			issue.canonical_key
				? HStack(h, {
						gap: "3",
						align: "start",
						className: "border-t border-border-subtle px-4 py-3",
					}).children(
						Icon(h, "CircleCheckIcon", {
							size: 16,
							className: "mt-0.5 shrink-0 text-severity-info",
						}),
						h.div
							.class("min-w-0 flex-1")
							.children(
								Typography(h, { size: "xs", tone: "muted", as: "p" }).children(labels.to),
								h.code
									.class("font-mono text-sm break-all text-foreground")
									.children(issue.canonical_key),
							),
					)
				: null,
		),
		note === null ? null : h.p.class("mt-2 text-xs leading-relaxed text-muted-foreground").children(note),
	)
}

const CautionCallout = (h: H, issue: V2Recommendation) =>
	h.div
		.class("rounded-r-md border-l-2 border-severity-warn bg-severity-warn-a1 px-4 py-3")
		.children(
			Typography(h, { size: "sm", tone: "soft", as: "p", className: "leading-relaxed" }).children(
				Typography(h, { tone: "warning", weight: "medium" }).children("Note:"),
				" ",
				isApplyable(issue) && issue.canonical_key
					? [
							"Applying creates an ingest mapping that copies",
							" ",
							Code(h, issue.source_key),
							" →",
							" ",
							Code(h, issue.canonical_key),
							" on newly ingested spans. Existing spans aren't rewritten, and the mapping never overwrites a target that already exists.",
						]
					: [
							"Maple can't resolve this with an ingest mapping. The fix is to rename the attribute at your SDK / instrumentation so spans emit the conforming key.",
						],
			),
		)

const MappingBlock = (h: H, issue: V2Recommendation) => {
	const live = issue.status === "applied"
	const snippet = `WHEN span attribute \`${issue.source_key}\` is present\nCOPY → \`${issue.canonical_key}\``
	return h.section(
		SectionHeading(h, { title: live ? "Active ingest mapping" : "What Apply does", variant: "eyebrow" }),
		Panel(h, { tone: "muted" }).children(
			HStack(h, {
				align: "center",
				justify: "between",
				className: stripClass("head", "border-border-subtle"),
			}).children(
				Typography(h, { size: "xs", tone: "muted" }).children(
					live ? "This mapping is live" : "Ingest attribute mapping",
				),
				CopyButton(h, {
					props: {
						value: snippet,
						label: "Mapping",
						size: "icon-sm",
						slot: "tooltip-trigger",
						hasTooltip: true,
					},
					onEmit: {
						Copied: () => RecommendationMessage.CopiedMapping(),
						FailedCopy: () => RecommendationMessage.FailedCopyMapping(),
					},
				}),
			),
			h.div
				.class("space-y-1.5 px-4 py-3 font-mono text-xs leading-relaxed")
				.children(
					HStack(h, { gap: "3", align: "baseline" }).children(
						h.span.class("w-12 shrink-0 text-muted-foreground").children("when"),
						h.span
							.class("break-all")
							.children(
								"span attribute ",
								Typography(h, { tone: "foreground" }).children(issue.source_key),
								" is present",
							),
					),
					HStack(h, { gap: "3", align: "baseline" }).children(
						h.span.class("w-12 shrink-0 text-muted-foreground").children("copy"),
						h.span
							.class("break-all")
							.children(
								Typography(h, { tone: "muted" }).children("→"),
								" ",
								h.span.class("text-severity-info").children(issue.canonical_key ?? ""),
							),
					),
				),
		),
	)
}

const SdkFixBlock = (h: H, issue: V2Recommendation) =>
	h.section(
		SectionHeading(h, { title: "How to fix", variant: "eyebrow" }),
		Panel(h, { tone: "muted", className: "px-4 py-3" }).children(
			Typography(h, { size: "sm", tone: "muted", as: "p", className: "leading-relaxed" }).children(
				"Rename ",
				Code(h, issue.source_key),
				issue.canonical_key
					? [" ", "to ", Code(h, issue.canonical_key)]
					: [" to a lowercase, dotted semantic-convention key"],
				" ",
				"where your spans are created (the instrumentation / SDK). Once the conforming key appears on incoming spans, this recommendation resolves automatically.",
			),
		),
	)

export const Body = (h: H, issue: V2Recommendation) => [
	Summary(h, issue),
	ChangeBreakdown(h, issue),
	CautionCallout(h, issue),
	// Resolved means the SDK stopped sending the key: no mapping is live, and none is left to apply.
	...(issue.status === "resolved"
		? []
		: [isApplyable(issue) && issue.canonical_key ? MappingBlock(h, issue) : SdkFixBlock(h, issue)]),
]

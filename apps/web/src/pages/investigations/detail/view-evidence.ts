// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Evidence tab, its trace chips, the audit trail under the finding and the follow-up button. */
import type { V2Investigation } from "@maple/domain/http/v2"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { countLabel, EMPTY_VALUE, formatNumber } from "@maple/ui/lib/format"
import { shortId } from "@maple/ui/lib/ids"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Pressable } from "@maple/views/kit/Pressable"
import { SkeletonLine } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import type { TooltipParts } from "@maple/views/kit/Tooltip"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import { ORIGIN } from "../../../kit/InvestigationMarks"
import { SectionHeading } from "../../../kit/SectionHeading"
import { type ChipPlace, traceTipId } from "./derive"
import type { Escalation } from "./queries"
import { matchRead, type Read } from "./view-signals"

type Content<M> = View.Content<M> | string
type TipTarget = Parameters<TooltipParts["trigger"]>[0]

/** Puts the one trace tooltip's trigger on a chip, by its trigger id. */
export type TipTrigger = <B extends TipTarget>(builder: B, id: string) => B

type EvidenceItem = NonNullable<V2Investigation["report"]>["evidence"][number]

/** The traces (full id on the tooltip) and log patterns behind a finding. */
export const EvidenceChips = <M>(h: Html.H<M>, item: EvidenceItem, place: ChipPlace, trigger: TipTrigger) =>
	item.traceIds.length === 0 && item.logPatterns.length === 0
		? null
		: HStack(h, { gap: "1.5", wrap: true }).children(
				Arr.map(item.traceIds, (traceId) =>
					trigger(
						h.a
							.key(traceId)
							.attrs({ href: `/traces/${traceId}`, class: "rounded-sm" })
							.children(
								InlineCode(h, {
									size: "2xs",
									tone: "primary",
									surface: "strong-on-press",
									className: "px-1.5 py-0.5",
								}).children(shortId(traceId, "generic", { ellipsis: true })),
							),
						traceTipId(place, traceId),
					),
				),
				Arr.map(item.logPatterns, (pattern) =>
					InlineCode(h, {
						size: "2xs",
						tone: "muted",
						surface: "strong",
						className: "px-1.5 py-0.5",
					}).children(pattern),
				),
			)

const Pair = <M>(h: Html.H<M>, label: string, children: ReadonlyArray<Content<M>>) =>
	HStack(h, { gap: "2", align: "baseline", shrink: true, as: "span" }).children(
		Typography(h, { tone: "muted", className: "shrink-0" }).attr("title", label).children(label),
		Typography(h, { tone: "foreground", truncate: true, className: "min-w-0" }).children(children),
	)

const ESCALATION_LABEL = { queued: "Queued", sent: "Sent", skipped: "Skipped", failed: "Failed" } as const

const EscalationPair = <M>(h: Html.H<M>, attempt: Escalation | null) => {
	if (attempt === null) return []
	const failedCount = Arr.filter(
		attempt.destinations,
		(destination) => destination.status === "failed",
	).length
	return [
		Pair(h, "Escalation", [
			Typography(h, { tone: attempt.status === "failed" ? "error" : "foreground" })
				.attrs({
					title: Arr.join(
						Arr.map(
							attempt.destinations,
							(destination) => `${destination.name}: ${destination.status}`,
						),
						"\n",
					),
				})
				.children(
					ESCALATION_LABEL[attempt.status],
					attempt.destinations.length > 0
						? ` · ${countLabel(attempt.destinations.length, "destination")}`
						: "",
					failedCount > 0 ? ` · ${failedCount} failed` : "",
				),
		]),
	]
}

/** `Escalation`: whether this run's diagnosis reached anyone, its skeleton, or its failure. */
const EscalationRow = <M>(h: Html.H<M>, read: Read<Escalation | null>, onRetry: M) =>
	matchRead<Escalation | null, ReadonlyArray<View.Content<M>>>(read, {
		onEmpty: () => [
			HStack(h, { gap: "2", align: "center", as: "span" }).children(
				Typography(h, { tone: "muted" }).children("Escalation"),
				SkeletonLine(h, { width: "24" }),
			),
		],
		onFailure: (failure) => [
			ErrorState(h, { failure, title: "Couldn't load the escalation", variant: "quiet", onRetry }),
		],
		onData: (attempt) => EscalationPair(h, attempt),
	})

const ReferenceLink = <M>(h: Html.H<M>, label: string, url: string) => {
	const link = TextLink(h, { href: url, weight: "normal", className: "block truncate" })
	return (Str.startsWith("/")(url) ? link : link.attrs({ rel: "noreferrer", target: "_blank" })).children(
		label,
	)
}

export type MetaOptions<M> = Readonly<{ escalation: Read<Escalation | null>; onRetryEscalation: M }>

/** The audit trail under the finding. */
export const InvestigationMeta = <M>(
	h: Html.H<M>,
	investigation: V2Investigation,
	options: MetaOptions<M>,
) => {
	const { snapshot, subject } = investigation
	const issueId = subject.type === "incident" ? subject.issue_id : null
	const input = investigation.input_tokens
	const output = investigation.output_tokens
	const tokens =
		input === null && output === null
			? null
			: `${input === null ? EMPTY_VALUE : formatNumber(input)} in · ${output === null ? EMPTY_VALUE : formatNumber(output)} out`
	const opened =
		investigation.seeded_by === "system"
			? "Opened automatically by Maple"
			: "Opened by a member of your team"
	return VStack(h, { gap: "3", as: "section", className: "shrink-0 border-t pt-5" }).children(
		Eyebrow(h, { as: "h2", className: "block mb-0" }, ["Linked"]),
		HStack(h, { align: "baseline", wrap: true, className: "gap-x-8 gap-y-2.5 text-xs" }).children(
			Pair(h, "Origin", [
				Typography(h, { tone: "foreground" }).children(ORIGIN[investigation.seeded_by]),
			]),
			issueId
				? Pair(h, "Issue", [
						TextLink(h, {
							href: `/errors/issues/${issueId}`,
							isMono: true,
							weight: "normal",
							className: "block max-w-60 truncate",
						})
							.attr("title", issueId)
							.children(issueId),
					])
				: null,
			subject.type === "incident"
				? Pair(h, "Incident", [
						h.code
							.attrs({ title: subject.incident_id, class: "max-w-60 truncate font-mono" })
							.children(subject.incident_id),
					])
				: null,
			Arr.map(snapshot.references, (reference) =>
				Pair(h, reference.label, [ReferenceLink(h, reference.label, reference.url)]),
			),
			issueId ? EscalationRow(h, options.escalation, options.onRetryEscalation) : [],
		),
		Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(
			Arr.join(
				Arr.filter([investigation.model, tokens, opened], (part): part is string => Boolean(part)),
				" · ",
			),
		),
	)
}

/** Hands the question to the Chat tab. */
export const FollowUpButton = <M>(h: Html.H<M>, onClick: M) =>
	Pressable(h, {
		className:
			"flex h-10.5 w-full items-center gap-3 rounded-md border border-input bg-card px-3.5 text-left hover:border-border-strong active:border-border-strong hover:bg-surface-sunken active:bg-surface-sunken",
	})
		.on("click", onClick)
		.children(
			Icon(h, "ChatBubbleSparkleIcon", { size: 14, className: "shrink-0 text-primary" }),
			h.span
				.class("min-w-0 flex-1 truncate text-sm text-muted-foreground")
				.children("Ask a follow-up: challenge the cause, widen the window, check another service…"),
			HStack(h, {
				align: "center",
				justify: "center",
				as: "span",
				className: "size-6.5 shrink-0 rounded-md bg-muted",
			})
				.attr("aria-hidden", "true")
				.children(Icon(h, "ArrowUpIcon", { size: 12, className: "text-muted-foreground" })),
		)

/** The suspected cause, one line above the evidence. */
const CauseRecap = <M>(h: Html.H<M>, investigation: V2Investigation) =>
	Option.match(
		Option.filter(
			Option.map(Option.fromNullishOr(investigation.report?.suspectedCause), Str.trim),
			(text) => text !== "",
		),
		{
			onNone: () => null,
			onSome: (cause) =>
				HStack(h, {
					gap: "3",
					align: "baseline",
					className: "shrink-0 overflow-hidden rounded-r-xl border bg-card py-3 pl-0 pr-5",
				}).children(
					h.span.attrs({
						"aria-hidden": "true",
						class: "h-full w-[3px] shrink-0 self-stretch bg-primary",
					}),
					Eyebrow(h, { tone: "primary", className: "shrink-0 pl-4" }, ["Cause"]),
					h.p.class("min-w-0 flex-1 text-sm text-foreground").children(cause),
				),
		},
	)

const hasContent = (item: EvidenceItem) =>
	item.note !== "" || item.traceIds.length > 0 || item.logPatterns.length > 0

export const EvidenceTab = <M>(h: Html.H<M>, investigation: V2Investigation, trigger: TipTrigger) => {
	const evidence = Arr.filter(investigation.report?.evidence ?? [], hasContent)
	if (evidence.length === 0)
		return VStack(h, { gap: "6", className: "shrink-0" }).children(
			CauseRecap(h, investigation),
			EmptyMessage(h, { size: "sm", className: "py-10" }).children(
				investigation.status === "investigating"
					? "Evidence appears here as the lenses report."
					: investigation.status === "inconclusive"
						? "This run promoted no cause, so it attached no evidence. What it did rule out is on the Overview."
						: "This pass recorded no evidence.",
			),
		)
	const traceCount = Arr.reduce(evidence, 0, (total, item) => Num.sum(total, item.traceIds.length))
	return VStack(h, { gap: "6", className: "shrink-0" }).children(
		CauseRecap(h, investigation),
		VStack(h, { as: "section", className: "shrink-0 gap-3.5" }).children(
			SectionHeading(h, {
				title: "Evidence",
				hint: `${countLabel(evidence.length, "finding")}${traceCount > 0 ? ` · ${countLabel(traceCount, "trace")}` : ""}`,
			}),
			h.ol.class("flex flex-col border-t").children(
				Arr.map(evidence, (item, index) =>
					HStack(h, { as: "li", gap: "4", align: "start", className: "border-b px-1 py-4" })
						.key(`${index}:${item.note}`)
						.children(
							h.span
								.class(
									"mt-0.5 w-5.5 shrink-0 text-xs font-medium text-muted-foreground tabular-nums",
								)
								.children(Str.padStart(2, "0")(String(Num.increment(index)))),
							VStack(h, { gap: "2", shrink: true, grow: true }).children(
								item.note
									? Typography(h, {
											size: "sm",
											tone: "foreground",
											as: "p",
											className: "leading-6",
										}).children(item.note)
									: null,
								EvidenceChips(h, item, "evidence", trigger),
							),
						),
				),
			),
		),
	)
}

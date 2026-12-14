// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The findings list the run page and the Findings tab share (Effect UI), as
 * `page/security/kit/findings-view`: severity tabs, collapsible groups, one dense line per finding.
 */
import type { SecurityAuditFinding } from "@maple/domain/http"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Badge } from "@maple/views/kit/Display"
import { LaneLink } from "@maple/views/kit/LaneLink"
import { Icon } from "@maple/views/kit/Icon"
import { MiddleTruncate } from "@maple/views/kit/MiddleTruncate"
import { Pressable } from "@maple/views/kit/Pressable"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import { SEVERITY_FILL } from "../../../kit/issue-severity"
import {
	BUCKET_LABEL,
	type BucketCounts,
	bucketOf,
	type FindingSection,
	isUnverified,
	SCORED_BUCKETS,
	type SeverityBucket,
} from "./findings"
import { locationOf } from "./format"
import { IssueSeverityIcon } from "../../../kit/AlertMarks"
import { SecuritySeverityBadge } from "../Parts"

/** Copy for the hint on each group, where the bucket needs one. */
export const SECTION_HINT = {
	critical: null,
	high: null,
	medium: null,
	low: null,
	informational: null,
	needs_validation: "No severity estimate",
	rejected: "Disproved by a second model",
} satisfies Record<SeverityBucket, string | null>

/** A dot per bucket: the severity ramp, a hollow ring for info, dashed for an unproven lead. */
export const BucketDot = <M>(h: Html.H<M>, bucket: SeverityBucket, className?: string) =>
	StatusDot(h, {
		tone: "custom",
		size: "lg",
		className: cn(
			bucket === "informational"
				? "border-2 border-foreground-subtle"
				: bucket === "needs_validation"
					? "border-2 border-dashed border-muted-foreground"
					: bucket === "rejected"
						? "bg-foreground-faint"
						: SEVERITY_FILL[bucket],
			className,
		),
	})

/** Linear's priority marks; only critical is coloured. `isQuiet` draws an estimate a step quieter. */
export const BucketIcon = <M>(h: Html.H<M>, bucket: SeverityBucket, isQuiet = false) => {
	const quiet = isQuiet ? "text-foreground-subtle" : undefined
	switch (bucket) {
		case "critical":
			return IssueSeverityIcon(h, "critical", 14)
		case "high":
		case "medium":
		case "low":
			return IssueSeverityIcon(h, bucket, 14, quiet ?? "text-foreground")
		case "informational":
			return IssueSeverityIcon(h, null, 14, quiet)
		case "needs_validation":
			return HStack(h, {
				align: "center",
				justify: "center",
				inline: true,
				as: "span",
				className: "size-3.5",
			})
				.attrs({ role: "img", "aria-label": "Needs validation" })
				.children(
					h.span.class("size-3 rounded-full border-[1.5px] border-dashed border-muted-foreground"),
				)
		case "rejected":
			return Icon(h, "CircleXmarkIcon", { size: 14, className: "text-muted-foreground" })
	}
}

export const BucketBadge = <M>(h: Html.H<M>, bucket: SeverityBucket) =>
	bucket === "needs_validation"
		? Badge(h, { variant: "outline", className: "border-dashed" }).children("Needs validation")
		: bucket === "rejected"
			? Badge(h, { variant: "muted", className: "line-through" }).children("Rejected")
			: SecuritySeverityBadge(h, bucket)

/** The severity a finding reads at: a scored lead says its severity is an estimate. */
export const FindingBadge = <M>(h: Html.H<M>, finding: SecurityAuditFinding) =>
	isUnverified(finding)
		? Badge(h, { variant: "outline", className: "border-dashed" }).children(
				`${BUCKET_LABEL[bucketOf(finding)]} · unverified`,
			)
		: BucketBadge(h, bucketOf(finding))

/** A compact estimated severity for narrow columns; pair it with `UnverifiedChip`. */
export const EstimatedSeverityBadge = <M>(h: Html.H<M>, finding: SecurityAuditFinding) =>
	Badge(h, { variant: "outline", className: "border-dashed" }).children(BUCKET_LABEL[bucketOf(finding)])

/** A scored lead's mark: its severity, quieter and labelled, until something proves it. */
export const UnverifiedChip = <M>(h: Html.H<M>) =>
	h.span
		.attrs({
			title: "Severity estimated from the source; not proven by running the code",
			class: "rounded-sm border border-dashed border-foreground-subtle px-1.5 py-px text-2xs text-muted-foreground",
		})
		.children("Unverified")

export const TrailingText = <M>(h: Html.H<M>, text: string, className?: string) =>
	h.span.class(cn(typographyClass({ size: "xs", tone: "muted" }), className)).children(text)

export type SeverityTabsOptions<M> = Readonly<{
	counts: BucketCounts
	active: SeverityBucket | null
	/** Null is "All". */
	onPick: (bucket: SeverityBucket | null) => M
	label: string
}>

/** One click per severity; a bucket with nothing in it stays out of the way unless it is picked. */
export const SeverityTabs = <M>(h: Html.H<M>, options: SeverityTabsOptions<M>) => {
	const total = Arr.reduce(SCORED_BUCKETS, 0, (sum, bucket) => Num.sum(sum, options.counts[bucket]))
	return SegmentedSelect<SeverityBucket | "all", M>(h, {
		size: "sm",
		ariaLabel: options.label,
		className: "max-w-full overflow-x-auto",
		value: options.active ?? "all",
		onChange: (value) => options.onPick(value === "all" ? null : value),
		options: [
			{ value: "all", label: `All ${total}` },
			...Arr.map(
				Arr.filter(
					SCORED_BUCKETS,
					(bucket) => options.counts[bucket] > 0 || options.active === bucket,
				),
				(bucket) => ({
					value: bucket,
					label: `${BUCKET_LABEL[bucket]} ${options.counts[bucket]}`,
					icon: BucketIcon(h, bucket),
				}),
			),
		],
	})
}

export type FindingRowOptions<M> = Readonly<{
	finding: SecurityAuditFinding
	/** Opens the finding: a link to its page or a message for a side sheet. */
	open: Readonly<{ href: string }> | Readonly<{ onClick: M }>
	/** Right-aligned metadata, Linear's labels and dates. */
	trailing: View.Children<M>
}>

/** Why a lead is unproven, or why a claim was disproved. */
const noteOf = (finding: SecurityAuditFinding): string | null =>
	finding.record.verdict === "needs_validation"
		? (finding.record.blockers[0] ?? null)
		: finding.record.verdict === "rejected"
			? finding.record.reason
			: null

const ROW_CLASS =
	"flex min-h-10 w-full min-w-0 items-center gap-3 py-1.5 pr-3 pl-8 text-left outline-none hover:bg-surface-sunken active:bg-surface-sunken focus-visible:bg-surface-strong focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"

/** One line per finding; the whole line is the target. */
const FindingRow = <M>(h: Html.H<M>, options: FindingRowOptions<M>) => {
	const { finding } = options
	const location = locationOf(finding.record)
	const note = noteOf(finding)
	const meta = [
		...(location === null
			? []
			: [
					MiddleTruncate(h, {
						text: location,
						tail: Num.ReducerMin.combine(
							28,
							Num.subtract(
								location.length,
								Option.getOrElse(Str.lastIndexOf("/")(location), () => -1),
							),
						),
						mono: true,
					}),
				]),
		...(note === null ? [] : [Typography(h, { truncate: true }).attr("title", note).children(note)]),
	]
	const children = [
		BucketIcon(h, bucketOf(finding), isUnverified(finding)),
		VStack(h, { gap: "0.5", shrink: true, grow: true }).children(
			Typography(h, {
				size: "sm",
				truncate: true,
				className: cn(finding.verdict === "rejected" && "text-muted-foreground line-through"),
			})
				.attr("title", finding.record.title)
				.children(finding.record.title),
			...(meta.length === 0
				? []
				: [
						HStack(h, {
							gap: "2",
							shrink: true,
							className: "hidden text-xs text-muted-foreground md:flex",
						}).children(...meta),
					]),
		),
		HStack(h, { gap: "3", className: "shrink-0" }).children(
			...(isUnverified(finding) ? [UnverifiedChip(h)] : []),
			...options.trailing,
		),
	]
	return h.li
		.key(`${finding.targetId}/${finding.fingerprint}`)
		.class("border-b border-border-subtle")
		.children(
			"href" in options.open
				? LaneLink(h, { href: options.open.href, isSelected: false, className: ROW_CLASS }).children(
						...children,
					)
				: Pressable(h, { className: ROW_CLASS })
						.on("click", options.open.onClick)
						.children(...children),
		)
}

export type FindingGroupsOptions<M> = Readonly<{
	sections: ReadonlyArray<FindingSection>
	collapsed: ReadonlyArray<SeverityBucket>
	onToggle: (bucket: SeverityBucket) => M
	row: (finding: SecurityAuditFinding) => FindingRowOptions<M>
	label: string
}>

/** "unverified" when a whole group is estimates, "2 unverified" when some are, nothing otherwise. */
const unverifiedNote = <M>(h: Html.H<M>, rows: ReadonlyArray<SecurityAuditFinding>) => {
	const count = Arr.filter(rows, isUnverified).length
	return count === 0 ? [] : [TrailingText(h, count === rows.length ? "unverified" : `${count} unverified`)]
}

const GROUP_HEADER =
	"sticky top-0 z-1 flex h-9 w-full items-center gap-2 border-b border-border-subtle bg-surface-sunken px-3 text-left backdrop-blur hover:bg-surface-strong active:bg-surface-strong"

/** Groups by bucket, each under a sticky header that folds its rows, as Linear groups by priority. */
export const FindingGroups = <M>(h: Html.H<M>, options: FindingGroupsOptions<M>) =>
	VStack(h, { className: "-mb-px" })
		.attr("aria-label", options.label)
		.children(
			...Arr.map(options.sections, ({ bucket, rows }) => {
				const isCollapsed = options.collapsed.includes(bucket)
				const hint = SECTION_HINT[bucket]
				return h.section
					.key(bucket)
					.attr("aria-label", BUCKET_LABEL[bucket])
					.children(
						Pressable(h, { className: GROUP_HEADER })
							.attr("aria-expanded", isCollapsed ? "false" : "true")
							.on("click", options.onToggle(bucket))
							.children(
								Icon(h, isCollapsed ? "ChevronRightIcon" : "ChevronDownIcon", {
									size: 12,
									className: "text-muted-foreground",
								}),
								BucketIcon(h, bucket),
								Typography(h, { size: "sm", weight: "medium" }).children(
									BUCKET_LABEL[bucket],
								),
								Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
									String(rows.length),
								),
								...unverifiedNote(h, rows),
								...(hint === null
									? []
									: [
											h.span
												.class(
													"ml-auto hidden text-xs text-muted-foreground md:inline",
												)
												.children(hint),
										]),
							),
						...(isCollapsed
							? []
							: [
									VStack(h, { as: "ul" }).children(
										...Arr.map(rows, (finding) => FindingRow(h, options.row(finding))),
									),
								]),
					)
			}),
		)

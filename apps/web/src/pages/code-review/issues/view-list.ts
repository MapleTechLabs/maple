// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Issues list's rows, as `page/code-review/issues/view-list`. */
import type { CodeReviewFinding } from "@maple/domain/http"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Badge } from "@maple/views/kit/Display"
import { ListRow } from "@maple/views/kit/ListRow"
import { MiddleTruncate } from "@maple/views/kit/MiddleTruncate"
import { Panel } from "@maple/views/kit/Panel"
import { DividedList } from "@maple/views/kit/Rule"
import { HStack } from "@maple/views/kit/Stack"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import {
	CATEGORY_LABELS,
	FINDING_STATUS_LABELS,
	SEVERITY_LABELS,
	SEVERITY_TONE,
} from "../model/kit/code-review-format"
import { RelativeTime } from "../../../kit/RelativeTime"
import { type H, IssuesMessage as Msg } from "./def"

/** Last path segment: kept visible when a long path middle-truncates. */
const basename = (path: string) =>
	Str.slice(
		Option.match(Str.lastIndexOf("/")(path), {
			onNone: () => 0,
			onSome: (slash) => Num.increment(slash),
		}),
	)(path)

type RowContext = Readonly<{ selected: string | undefined; nowMs: number; timeZone: string }>

const FindingRow = (h: H, finding: CodeReviewFinding, context: RowContext) =>
	h.li.key(finding.id).children(
		ListRow(h, {
			as: "button",
			selected: finding.reviewId === context.selected,
			leading: h.span
				.class(cn("w-16 text-xs font-medium", TONE_TEXT[SEVERITY_TONE[finding.severity]]))
				.children(SEVERITY_LABELS[finding.severity]),
			title: finding.title,
			meta: HStack(h, { gap: "1.5", shrink: true, as: "span" }).children(
				MiddleTruncate(h, {
					text: `${finding.path}:${finding.line}`,
					tail: Num.ReducerMin.combine(
						40,
						Array.from(`${basename(finding.path)}:${finding.line}`).length,
					),
					mono: true,
				}),
				h.span
					.attrs({
						class: "min-w-0 max-w-[45%] shrink-0 truncate",
						title: `${finding.repositoryFullName}#${finding.number}`,
					})
					.children("· ", finding.repositoryFullName, "#", String(finding.number)),
			),
			trailing: [
				h.span
					.class("hidden w-28 truncate text-xs text-muted-foreground sm:block")
					.children(CATEGORY_LABELS[finding.category]),
				// A fixed column, so the state chips line up whatever their label.
				h.span
					.class("w-20")
					.children(
						Badge(h, { variant: "outline", size: "sm" }).children(
							FINDING_STATUS_LABELS[finding.status],
						),
					),
				RelativeTime(h, {
					value: finding.createdAt,
					nowMs: context.nowMs,
					timeZone: context.timeZone,
					className: "hidden w-20 text-right text-xs text-muted-foreground md:block",
				}),
			],
		}).on("click", Msg.ClickedFinding({ reviewId: finding.reviewId })),
	)

export const FindingsList = (h: H, findings: ReadonlyArray<CodeReviewFinding>, context: RowContext) =>
	Panel(h).children(
		DividedList(h, { as: "ul", bordered: false }).children(
			Arr.map(findings, (finding) => FindingRow(h, finding, context)),
		),
	)

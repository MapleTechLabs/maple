import { formatNumber, formatPercent, pluralize } from "@maple/ui/lib/format"
import { TONE_FILL } from "@maple/ui/lib/tone"
import {
	commonErrorPrefix,
	type ErrorTextToken,
	errorTextTokens,
	errorTrendBucket,
	failureStatus,
	fillTrend,
	unwrapToolErrorText,
} from "../../../kit/tools/tool-error-display"
import { UNGROUPED_FINGERPRINT } from "@maple/web-data/lib/tool-analytics"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { ErrorTextLine, FailureStatusLine, MaskChip, windowRangeLabel } from "../../../kit/ToolErrorParts"
import type { ToolErrorRow } from "../../../kit/tools/model"
import { ShareCell, Th, ToolTable, ToolTableBody, ToolTableHead, ToolTableRow } from "../../../kit/ToolTable"
import { ToolMessage as Message } from "./messages"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { columnClass } from "@maple/views/kit/column.helpers"
import { DisclosureChevron } from "@maple/views/kit/DisclosureChevron"
import { Number as Num, Array as Arr, String as Str, Option } from "effect"
import { type SortState, sortRows } from "../../../kit/table-sort"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { styleText } from "@maple/views/kit/style-text"
import { RelativeTime } from "../../../kit/RelativeTime"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { MiniBars } from "@maple/views/kit/MiniBars"
import { Pressable } from "@maple/views/kit/Pressable"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<Message>

const VISIBLE_GROUPS = 10

const MASK_MEANINGS = new Map([
	["[*]", "index"],
	["<n>", "number"],
	["<ts>", "timestamp"],
	["<id>", "id"],
	["<email>", "email"],
	["<url>", "host"],
])

type Range = Readonly<{ startMs: number; endMs: number }>

export type Prepared = ToolErrorRow &
	Readonly<{
		tokens: ReadonlyArray<ErrorTextToken>
		display: string
		share: number
		spark: ReadonlyArray<number>
	}>

/** Messages unwrapped, the shared prefix hoisted, trends filled over the window. */
export const prepare = (rows: ReadonlyArray<ToolErrorRow>, range: Range) => {
	const failures = Arr.reduce(rows, 0, (sum, row) => Num.sum(sum, row.calls))
	const bucket = errorTrendBucket(range.startMs, range.endMs)
	const texts = Arr.map(rows, (row) => unwrapToolErrorText(row.message).text)
	const prefix = commonErrorPrefix(
		Arr.filter(texts, (text, index) => text !== "" && rows[index]?.fingerprint !== UNGROUPED_FINGERPRINT),
	)
	const types = new Set(
		Arr.flatMap(rows, (row) => (row.fingerprint === UNGROUPED_FINGERPRINT ? [] : [row.errorType])),
	)
	const [onlyType] = types
	const errorType = rows.length > 1 && types.size === 1 && onlyType !== "" ? onlyType : undefined
	return {
		prefix,
		errorType,
		rows: Arr.map(rows, (row, index): Prepared => {
			const text = texts[index] ?? ""
			const display =
				prefix !== "" && Str.startsWith(prefix)(text) ? Str.slice(prefix.length)(text) : text
			return {
				...row,
				display,
				tokens: errorTextTokens(display),
				share: failures > 0 ? Num.divideUnsafe(row.calls, failures) : 0,
				spark: fillTrend(row.trend, range.startMs, range.endMs, bucket.seconds),
			}
		}),
	}
}

const SORT_FIELDS = new Map<string, (row: Prepared) => number>([
	["calls", (row) => row.calls],
	["sessions", (row) => row.sessions],
	["lastSeen", (row) => row.lastSeen],
])

const groupTitle = (h: H, row: Prepared) =>
	row.fingerprint === UNGROUPED_FINGERPRINT
		? Typography(h, { tone: "muted", truncate: true }).children("Failures recorded before error grouping")
		: row.display === ""
			? Typography(h, { tone: "muted", truncate: true }).children("No error message recorded")
			: ErrorTextLine(h, row.tokens)

export type ErrorsTableInputs = Readonly<{
	rows: ReadonlyArray<ToolErrorRow>
	tool: string
	/** Every call the filters match; 0 with Failing only on, where the failures are all there is. */
	toolCalls: number
	isFiltered: boolean
	range: Range
	selected: string | undefined
	sort: SortState
	isExpanded: boolean
	isLoading: boolean
	failure: LoadFailure | undefined
	isWaiting: boolean
	nowMs: number
	timeZone: string
}>

const errorRow = (
	h: H,
	row: Prepared,
	inputs: ErrorsTableInputs,
	maxShare: number,
	sharedType: string | undefined,
) =>
	ToolTableRow(h, {
		onClick: Message.ClickedErrorRow({ fingerprint: row.fingerprint }),
		isSelected: row.fingerprint === inputs.selected,
		isToggle: true,
	})
		.key(row.fingerprint)
		.attr("title", row.display === "" ? undefined : row.display)
		.children(
			HStack(h, {
				gap: "2.5",
				align: "center",
				shrink: true,
				grow: true,
				as: "span",
				className: "w-0 overflow-hidden font-mono text-xs leading-4",
			}).children(
				groupTitle(h, row),
				sharedType === undefined && row.errorType !== ""
					? [
							Badge(h, {
								variant: "meta",
								size: "xs",
								className: "px-1.5",
								textTone: "crit",
							}).children(row.errorType),
						]
					: [],
				row.variants > 1
					? [
							h.span
								.class("shrink-0 pl-1.5 text-2xs leading-3.5 text-foreground-subtle")
								.children(String(row.variants), " variants"),
						]
					: [],
			),
			h.span.class("hidden w-24 shrink-0 items-center @min-[720px]/panel:flex").children(
				MiniBars(h, {
					values: row.spark,
					color: "var(--color-severity-error)",
					floor: 12.5,
					floorColor: "var(--input)",
					minHeight: 18.75,
					gap: row.spark.length > 12 ? 1 : 4.3,
					className: "h-4 w-24 shrink-0",
				}),
			),
			ShareCell(h, {
				ratio: row.share,
				max: maxShare,
				label: formatPercent(row.share, { floor: 0.01 }),
				tone: { bar: TONE_FILL.crit, text: "text-muted-foreground" },
			}),
			h.span
				.class("w-20 shrink-0 text-right text-xs tabular-nums text-foreground")
				.children(formatNumber(row.calls)),
			h.span
				.class(
					"hidden w-20 shrink-0 text-right text-xs tabular-nums text-muted-foreground @min-[640px]/panel:block",
				)
				.children(formatNumber(row.sessions)),
			RelativeTime(h, {
				value: row.lastSeen,
				variant: "orDate",
				nowMs: inputs.nowMs,
				timeZone: inputs.timeZone,
				className:
					"hidden w-24 shrink-0 text-right text-2xs tabular-nums text-foreground-subtle @min-[800px]/panel:block",
			}),
			HStack(h, {
				justify: "end",
				as: "span",
				className: typographyClass({ tone: "subtle", className: "w-3.5 shrink-0" }),
			}).children(Icon(h, "ChevronRightIcon", { size: 14 }).attr("aria-hidden", "true")),
		)

const LOADING_WIDTHS = [340, 260, 400]

const loadingRows = (h: H): ReadonlyArray<View.Content<Message>> =>
	Arr.map(LOADING_WIDTHS, (width, index) =>
		HStack(h, {
			gap: "3",
			align: "center",
			className: "h-[38px] border-b border-border-subtle px-3 last:border-0",
		})
			.key(String(width))
			.attr("style", styleText({ opacity: String(Num.subtract(1, Num.multiply(index, 0.2))) }))
			.children(
				h.span.class(columnClass({ min: "0" })).children(
					Skeleton(h, {
						className: "h-2.5",
						style: { width: `${width}px`, "max-width": "100%" },
					}),
				),
				h.span
					.class("hidden w-24 shrink-0 @min-[720px]/panel:block")
					.children(Skeleton(h, { className: "h-2.5 w-24" })),
				HStack(h, {
					gap: "2.5",
					align: "stretch",
					justify: "end",
					as: "span",
					className: "w-36 shrink-0",
				}).children(Skeleton(h, { className: "h-1 w-[60px]" }), h.span.class("w-[46px]")),
				HStack(h, {
					align: "stretch",
					justify: "end",
					as: "span",
					className: "w-20 shrink-0",
				}).children(Skeleton(h, { className: "h-2.5 w-7" })),
				h.span
					.class("hidden w-20 shrink-0 justify-end @min-[640px]/panel:flex")
					.children(Skeleton(h, { className: "h-2.5 w-[22px]" })),
				h.span
					.class("hidden w-24 shrink-0 justify-end @min-[800px]/panel:flex")
					.children(Skeleton(h, { className: "h-2.5 w-11" })),
				h.span.class("w-3.5 shrink-0"),
			),
	)

const head = (h: H, inputs: ErrorsTableInputs, headHint: string) => {
	const sortable = (label: string, key: string, hidden?: string) =>
		Th(h, {
			label,
			width: "w-20 shrink-0",
			align: "right",
			sortKey: key,
			sort: inputs.sort,
			onSort: (sortKey) => Message.ClickedErrorsSort({ key: sortKey }),
			hidden,
		})
	return ToolTableHead(h).children(
		HStack(h, {
			gap: "2.5",
			align: "baseline",
			shrink: true,
			grow: true,
			className: "w-0 text-2xs leading-3.5",
		}).children(
			Eyebrow(h, {}, ["Error"]),
			headHint === ""
				? []
				: [TruncatedText(h, { text: headHint, className: "text-foreground-subtle" })],
		),
		Th(h, {
			label: windowRangeLabel(inputs.range.startMs, inputs.range.endMs, inputs.timeZone),
			width: "w-24 shrink-0",
			hidden: "hidden @min-[720px]/panel:flex",
		}),
		Th(h, { label: "Share", width: columnClass({ width: "36", shrink: false, inset: "6" }) }),
		sortable("Count", "calls"),
		sortable("Sessions", "sessions", "hidden @min-[640px]/panel:flex"),
		Th(h, {
			label: "Last seen",
			width: "w-24 shrink-0",
			align: "right",
			sortKey: "lastSeen",
			sort: inputs.sort,
			onSort: (sortKey) => Message.ClickedErrorsSort({ key: sortKey }),
			hidden: "hidden @min-[800px]/panel:flex",
		}),
		h.span.class("w-3.5 shrink-0").attr("aria-hidden", "true"),
	)
}

const showMore = (h: H, hidden: ReadonlyArray<Prepared>, isExpanded: boolean) => {
	const hiddenCalls = Arr.reduce(hidden, 0, (sum, row) => Num.sum(sum, row.calls))
	return Pressable(h, {
		className:
			"flex h-[38px] w-full items-center gap-2.5 px-3 text-left font-mono text-xs hover:bg-surface-sunken active:bg-surface-sunken",
	})
		.attr("aria-expanded", isExpanded ? "true" : "false")
		.on("click", Message.ToggledErrorsExpanded())
		.children(
			DisclosureChevron(h, {
				isOpen: isExpanded,
				direction: "down",
				size: 12,
				className: "text-muted-foreground",
			}).attr("aria-hidden", "true"),
			Typography(h, { tone: "foreground" }).children(
				isExpanded
					? "Show fewer errors"
					: `Show ${formatNumber(hidden.length)} more ${pluralize(hidden.length, "error")}`,
			),
			isExpanded
				? []
				: [
						Typography(h, { tone: "subtle" }).children(
							formatNumber(hiddenCalls),
							` failed ${pluralize(hiddenCalls, "call")}`,
							hiddenCalls === hidden.length && hidden.length > 1 ? [", 1 each"] : [],
						),
					],
		)
}

const maskLabels = (rows: ReadonlyArray<Prepared>): ReadonlyArray<string> =>
	Arr.filter(
		[
			...new Set(
				Arr.flatMap(rows, (row) =>
					Arr.flatMap(row.tokens, (token) =>
						token.kind === "mask"
							? [token.label]
							: token.kind === "path"
								? Arr.flatMap(token.parts, (part) =>
										part.kind === "mask" ? [part.label] : [],
									)
								: [],
					),
				),
			),
		],
		(label) => MASK_MEANINGS.has(label),
	)

/** How one tool fails, one row per distinct error. */
export const ErrorsTable = (h: H, inputs: ErrorsTableInputs) => {
	const failures = Arr.reduce(inputs.rows, 0, (sum, row) => Num.sum(sum, row.calls))
	const prepared = prepare(inputs.rows, inputs.range)
	const maxShare = Arr.reduce(prepared.rows, 0, (max, row) => Num.ReducerMax.combine(max, row.share))
	const sorted = sortRows(prepared.rows, inputs.sort, (row, key) => SORT_FIELDS.get(key)?.(row))
	const visible = inputs.isExpanded ? sorted : sorted.slice(0, VISIBLE_GROUPS)
	const hidden = sorted.slice(VISIBLE_GROUPS)
	const status =
		inputs.rows.length === 0
			? undefined
			: failureStatus({
					lastSeen: Num.ReducerMax.combineAll(Arr.map(inputs.rows, (row) => row.lastSeen)),
					callsSince: Num.ReducerMin.combineAll(Arr.map(inputs.rows, (row) => row.callsSince)),
					failures,
					calls: inputs.toolCalls,
					nowMs: inputs.nowMs,
				})
	const masks = maskLabels(visible)
	const headHint = Arr.join(
		Arr.filter(
			[
				prepared.prefix === "" ? undefined : `all start “${Str.trim(prepared.prefix)}”`,
				Option.getOrUndefined(
					Option.map(
						Option.fromUndefinedOr(prepared.errorType),
						(errorType) => `error.type ${errorType}`,
					),
				),
			],
			(part) => part !== undefined,
		),
		" · ",
	)
	const isEmpty = !inputs.isLoading && inputs.failure === undefined && inputs.rows.length === 0
	const { startMs, endMs } = inputs.range
	return h.section
		.class("@container/panel min-w-0 border-b border-border px-(--page-gutter) pt-5 pb-4")
		.attr("aria-label", "Errors")
		.children(
			HStack(h, {
				align: "baseline",
				justify: "between",
				wrap: true,
				className: "gap-x-6 gap-y-1 pb-3",
			}).children(
				HStack(h, { gap: "2.5", align: "baseline" }).children(
					Typography(h, { size: "xs", tone: "foreground", weight: "medium" }).children("Errors"),
					inputs.isLoading
						? Skeleton(h, { className: "h-2.5 w-36 self-center" })
						: inputs.failure === undefined &&
								Typography(h, {
									size: "2xs",
									tone: "subtle",
									numeric: true,
									className: "leading-3.5",
								}).children(
									formatNumber(failures),
									" failed ",
									pluralize(failures, "call"),
									inputs.rows.length > 0
										? [
												` · ${formatNumber(inputs.rows.length)} ${pluralize(inputs.rows.length, "error")}`,
											]
										: [],
								),
				),
				status === undefined
					? []
					: [
							FailureStatusLine(h, {
								status,
								scope: "tool",
								timeZone: inputs.timeZone,
								nowMs: inputs.nowMs,
								calls: inputs.toolCalls,
								failures,
							}),
						],
			),
			isEmpty
				? VStack(h, { gap: "2", className: "border-t border-border px-3 py-5 font-mono" }).children(
						HStack(h, {
							gap: "2",
							align: "center",
							as: "span",
							className: "text-xs text-foreground",
						}).children(
							StatusDot(h, { tone: "ok" }),
							"No failed calls between",
							" ",
							windowRangeLabel(startMs, startMs, inputs.timeZone),
							" and",
							" ",
							windowRangeLabel(endMs, endMs, inputs.timeZone),
						),
						h.span
							.class("pl-3.5 text-xs text-muted-foreground")
							.children(
								inputs.toolCalls > 0
									? `All ${formatNumber(inputs.toolCalls)} ${inputs.tool} ${pluralize(inputs.toolCalls, "call")} in this window succeeded`
									: inputs.isFiltered
										? `No ${inputs.tool} calls in this window match the filters`
										: `${inputs.tool} was not called in this window`,
							),
					)
				: ToolTable(h).children(
						head(h, inputs, headHint),
						ToolTableBody(h, { isWaiting: inputs.isWaiting }).children(
							inputs.failure !== undefined
								? [
										ErrorState(h, {
											failure: inputs.failure,
											title: `Couldn't load ${inputs.tool} errors`,
											onRetry: Message.ClickedReload(),
										}),
									]
								: inputs.isLoading
									? loadingRows(h)
									: [
											...Arr.map(visible, (row) =>
												errorRow(h, row, inputs, maxShare, prepared.errorType),
											),
											...(hidden.length > 0
												? [showMore(h, hidden, inputs.isExpanded)]
												: []),
										],
						),
						...(masks.length > 0 && !inputs.isLoading
							? [
									HStack(h, {
										gap: "2",
										align: "center",
										wrap: true,
										className:
											"border-t border-border px-3 pt-3 font-mono text-2xs leading-3.5 text-foreground-subtle",
									}).children(
										h.span(
											"Calls with the same message are grouped; changing values are masked:",
										),
										Arr.map(masks, (label) =>
											HStack(h, { gap: "1.5", as: "span" })
												.key(label)
												.children(
													MaskChip(h, label, "", "text-2xs leading-3.5"),
													h.span(MASK_MEANINGS.get(label) ?? ""),
												),
										),
									),
								]
							: []),
					),
		)
}

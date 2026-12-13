// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { formatNumber } from "@maple/ui/lib/format"
import { unwrapToolErrorText, type VariantDifference } from "../../../kit/tools/tool-error-display"
import { sessionRowId } from "@maple/agent-sessions"
import { cn } from "@maple/ui/lib/utils"
import * as AsyncData from "@maple/views/data/async-data"
import { AppRoute, hrefOf } from "../../../route"
import { orderedSearch } from "../../../route/tanstack-search"
import { type ErrorDetail, type ModalState as Model } from "./modal-data"
import { ToolMessage as Message } from "./messages"
import type { ModalInputs } from "./ErrorModalView"
import { Number as Num, Array as Arr, String as Str } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { RelativeTime } from "../../../kit/RelativeTime"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { Meter } from "@maple/views/kit/Meter"
import { Pressable } from "@maple/views/kit/Pressable"
import { SelectableRow } from "@maple/views/kit/SelectableRow"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<Message>
type BreakdownRow = ErrorDetail["breakdown"][number]

const RAIL_TITLE = "font-mono text-xs font-medium text-foreground"

const variantText = (
	h: H,
	message: string,
	difference: VariantDifference | undefined,
): ReadonlyArray<View.Content<Message>> =>
	difference === undefined || difference.middle === ""
		? [Typography(h, { tone: "muted", truncate: true }).children(unwrapToolErrorText(message).text)]
		: [
				Typography(h, {
					tone: "muted",
					truncate: true,
					className: "min-w-0 whitespace-pre",
				}).children(difference.before),
				Typography(h, {
					tone: "foreground",
					weight: "medium",
					className: "shrink-0 whitespace-pre",
				}).children(difference.middle),
				Typography(h, {
					tone: "muted",
					truncate: true,
					className: "min-w-0 whitespace-pre",
				}).children(difference.after),
			]

/** The raw texts a group folded, where there is more than one; one narrows the samples. */
const variantsSection = (
	h: H,
	detail: ErrorDetail,
	total: number,
	differences: ReadonlyMap<string, VariantDifference>,
	selected: string | undefined,
) => {
	const max = Num.ReducerMax.combineAll([1, ...Arr.map(detail.variants, (row) => row.calls)])
	const isOnlyIndex = Arr.every([...differences.values()], (difference) =>
		/^\[\d+\]$/.test(difference.middle),
	)
	return VStack(h, { gap: "2", as: "section", className: "border-b border-border p-4" }).children(
		HStack(h, { gap: "2", align: "baseline", className: "pb-1" }).children(
			h.span.class(RAIL_TITLE).children("Variants"),
			Typography(h, { size: "2xs", tone: "subtle", numeric: true, className: "leading-3.5" }).children(
				formatNumber(total),
				" raw messages",
			),
		),
		Arr.map(detail.variants, (row) => {
			const isSelected = row.message === selected
			return Pressable(h, {
				isSelected,
				className: cn(
					"-mx-2 flex h-8 shrink-0 items-center gap-2.5 rounded-md px-2 text-left font-mono text-xs",
					isSelected ? "bg-primary-a2" : "hover:bg-surface-sunken active:bg-surface-sunken",
				),
			})
				.attr("title", unwrapToolErrorText(row.message).text)
				.key(row.message)
				.on("click", Message.ClickedVariant({ variant: isSelected ? undefined : row.message }))
				.children(
					HStack(h, {
						align: "baseline",
						shrink: true,
						grow: true,
						as: "span",
						className: "w-0 overflow-hidden whitespace-pre",
					}).children(variantText(h, row.message, differences.get(row.message))),
					Meter(h, {
						value: row.calls,
						max,
						minVisible: 4,
						tone: "crit",
						track: "muted",
						corners: "bar",
						className: "w-12 shrink-0",
					}),
					h.span
						.class("w-7 shrink-0 text-right tabular-nums text-foreground")
						.children(formatNumber(row.calls)),
				)
		}),
		h.p
			.class("pt-1 font-mono text-2xs leading-3.75 text-foreground-subtle")
			.children(
				isOnlyIndex
					? "Grouped because only the array index differs."
					: "Grouped because only masked values differ.",
				" ",
				"Select one to filter samples.",
			),
	)
}

const whereItHappens = (h: H, rows: ReadonlyArray<BreakdownRow>, isLoading: boolean) =>
	VStack(h, { as: "section", className: "gap-3.5 border-b border-border p-4" }).children(
		h.span.class(RAIL_TITLE).children("Where it happens"),
		isLoading && rows.length === 0
			? [
					VStack(h, { gap: "2" }).children(
						Skeleton(h, { className: "h-3 w-3/4" }),
						Skeleton(h, { className: "h-3 w-1/2" }),
					),
				]
			: [
					breakdown(
						h,
						"Model",
						fold(rows, (row) => row.model),
						"unattributed",
					),
					breakdown(
						h,
						"Service",
						fold(rows, (row) => row.service),
						"unknown",
					),
				],
	)

/**
 * The session a failure belongs to: the trace view filtered to this tool, and the failed call
 * opened in its span panel. Positioned, so it sits above a row's stretched button.
 */
export const sessionLink = (
	h: H,
	options: Readonly<{ tool: string; sessionId: string; spanId?: string; className?: string }>,
) =>
	h.a
		.class(
			cn(
				"group/link relative flex min-w-0 items-center gap-1.5 rounded-sm text-foreground hover:text-primary active:text-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
				options.className,
			),
		)
		.attrs({
			href: `${hrefOf(AppRoute.AgentSession({ sessionId: options.sessionId, search: {} }))}${orderedSearch(
				[
					["tool", options.tool],
					["view", "trace"],
					["span", options.spanId],
				],
			)}`,
			title: options.sessionId,
		})
		.children(
			Typography(h, { mono: true, truncate: true }).children(sessionRowId(options.sessionId)),
			Icon(h, "ExternalLinkIcon", { size: 10, className: "shrink-0 text-muted-foreground" }).attr(
				"aria-hidden",
				"true",
			),
		)

const sessionRowClass = (isSelected: boolean) =>
	cn(
		"group flex w-full shrink-0 items-center gap-3 border-b border-border-subtle pr-4 pl-4 text-left",
		!isSelected && "hover:bg-surface-sunken active:bg-surface-sunken",
	)

const LAST_CLASS = "w-14 shrink-0 text-right text-2xs tabular-nums text-foreground-subtle"

/** Which sessions hit this group; `All sessions` is the way back out of a selection. */
const sessionsSection = (h: H, model: Model, inputs: ModalInputs, detail: ErrorDetail) => {
	const { group, session: selected, nowMs, timeZone } = inputs
	const isLoading = !AsyncData.hasData(model.detail.data) && !AsyncData.isFailure(model.detail.data)
	return VStack(h, { as: "section" }).children(
		HStack(h, { gap: "2", align: "baseline", className: "px-4 pt-4 pb-2.5" }).children(
			h.span.class(RAIL_TITLE).children("Sessions"),
			Typography(h, { size: "2xs", tone: "subtle", numeric: true, className: "leading-3.5" }).children(
				formatNumber(group.sessions),
			),
		),
		Eyebrow(
			h,
			{
				variant: "mono",
				as: "div",
				className: "flex h-8 shrink-0 items-center gap-3 border-y px-4",
			},
			[
				h.span.class("grow").children("Session"),
				h.span.class("w-10 shrink-0 text-right").children("Hits"),
				h.span.class("w-14 shrink-0 text-right").children("Last"),
			],
		),
		Pressable(h, {
			isSelected: selected === undefined,
			selectedLane: selected === undefined,
			className: cn(sessionRowClass(selected === undefined), "h-10"),
		})
			.on("click", Message.ClickedSession({ session: undefined }))
			.children(
				h.span.class("grow font-mono text-xs font-medium text-foreground").children("All sessions"),
				h.span
					.class("w-10 shrink-0 text-right text-xs tabular-nums text-foreground")
					.children(formatNumber(group.calls)),
				RelativeTime(h, {
					value: group.lastSeen,
					nowMs,
					timeZone,
					variant: "orDate",
					className: LAST_CLASS,
				}),
			),
		isLoading && detail.sessions.length === 0
			? [
					VStack(h, { gap: "1.5", className: "px-4 py-3" }).children(
						Skeleton(h, { className: "h-10" }),
						Skeleton(h, { className: "h-10" }),
					),
				]
			: Arr.map(detail.sessions, (row) => {
					const isSelected = row.sessionId === selected
					return SelectableRow(h, {
						isSelected,
						className: cn(sessionRowClass(isSelected), "h-[52px]"),
					})
						.key(row.sessionId)
						.children(
							Pressable(h, {
								isSelected,
								label: `Show samples in ${sessionRowId(row.sessionId)}`,
								stretched: true,
							}).on(
								"click",
								Message.ClickedSession({
									session: isSelected ? undefined : row.sessionId,
								}),
							),
							VStack(h, {
								gap: "1",
								align: "start",
								shrink: true,
								as: "span",
								className: "w-0 grow",
							}).children(
								sessionLink(h, {
									tool: inputs.tool,
									sessionId: row.sessionId,
									className: "max-w-full font-mono text-xs",
								}),
								h.span
									.class(
										"w-full truncate font-mono text-2xs leading-3.5 text-foreground-subtle",
									)
									.children(
										row.service === ""
											? row.agentName === ""
												? row.vendorId
												: row.agentName
											: row.service,
									),
							),
							h.span
								.class("w-10 shrink-0 text-right text-xs tabular-nums text-foreground")
								.children(formatNumber(row.hits)),
							RelativeTime(h, {
								value: row.lastSeen,
								nowMs,
								timeZone,
								variant: "orDate",
								className: LAST_CLASS,
							}),
						)
				}),
		HStack(h, { gap: "2", align: "center", className: "h-9 shrink-0 px-4 font-mono text-xs" }).children(
			Typography(h, { tone: "muted" }).children(
				"Showing ",
				formatNumber(detail.sessions.length),
				" of ",
				formatNumber(group.sessions),
			),
			Typography(h, { tone: "subtle" }).children("by hits"),
		),
	)
}

/** The rail: the facts read's failure in its place, or what the read found. */
export const railView = (
	h: H,
	model: Model,
	inputs: ModalInputs,
	detail: ErrorDetail,
	differences: ReadonlyMap<string, VariantDifference>,
) => {
	const isLoading = !AsyncData.hasData(model.detail.data) && !AsyncData.isFailure(model.detail.data)
	const failure = AsyncData.isFailure(model.detail.data) ? model.detail.data.error : undefined
	return h.aside
		.class(
			"flex w-[340px] shrink-0 flex-col overflow-y-auto overscroll-contain border-r border-border bg-sidebar max-md:h-56 max-md:w-full max-md:border-r-0 max-md:border-b",
		)
		.children(
			failure !== undefined
				? [ErrorState(h, { failure, title: "Couldn't load this error's details" })]
				: [
						...(detail.variants.length > 1
							? [variantsSection(h, detail, inputs.group.variants, differences, inputs.variant)]
							: []),
						whereItHappens(h, detail.breakdown, isLoading),
						sessionsSection(h, model, inputs, detail),
					],
		)
}

/** The group's pairs folded to one key, the three busiest first. */
const fold = (rows: ReadonlyArray<BreakdownRow>, keyOf: (row: BreakdownRow) => string) =>
	[
		...Arr.reduce(rows, new Map<string, number>(), (totals, row) =>
			totals.set(keyOf(row), Num.sum(totals.get(keyOf(row)) ?? 0, row.calls)),
		).entries(),
	]
		.sort((a, b) => (b[1] !== a[1] ? Num.subtract(b[1], a[1]) : Str.localeCompare(b[0])(a[0])))
		.slice(0, 3)

const breakdown = (h: H, label: string, rows: ReadonlyArray<readonly [string, number]>, blank: string) => {
	const max = rows[0]?.[1] ?? 1
	return VStack(h, { gap: "1.5" }).children(
		Eyebrow(h, { variant: "mono", leading: "3.5" }, [label]),
		Arr.map(rows, ([key, calls], index) =>
			HStack(h, { gap: "2.5", align: "center", className: "font-mono text-xs leading-4" })
				.key(key)
				.children(
					h.span
						.class(
							cn(
								"w-0 min-w-0 flex-1 truncate",
								index === 0 ? "text-foreground" : "text-muted-foreground",
								key === "" && "italic",
							),
						)
						.children(key === "" ? blank : key),
					Meter(h, {
						value: calls,
						max,
						minVisible: 4,
						fillClassName: "bg-muted-foreground",
						track: "muted",
						corners: "bar",
						className: "w-14 shrink-0",
					}),
					h.span
						.class(
							cn(
								"w-10 shrink-0 text-right tabular-nums",
								index === 0 ? "text-foreground" : "text-muted-foreground",
							),
						)
						.children(formatNumber(calls)),
				),
		),
	)
}

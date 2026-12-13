// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { formatWarehouseDateTime } from "@maple/query-client"
import { formatBytes, formatNumber, pluralize } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import type { VariantDifference } from "../../../kit/tools/tool-error-display"
import { formatDurationNs } from "@maple/web-data/lib/tool-analytics"
import { formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import * as AsyncData from "@maple/views/data/async-data"
import { AppRoute, hrefOf } from "../../../route"
import { orderedSearch } from "../../../route/tanstack-search"
import { type ModalState as Model, type ToolErrorOccurrenceRow } from "./modal-data"
import { ToolMessage as Message } from "./messages"
import { currentOf, occurrencesOf, pagingOf } from "./modal-data"
import { sampleBody } from "./ErrorModalPayload"
import { sessionLink } from "./ErrorModalRail"
import type { ModalInputs } from "./ErrorModalView"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Badge } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Pressable } from "@maple/views/kit/Pressable"
import { Skeleton, SkeletonLine } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink, TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<Message>

/** The read's own page size: what "Load N more" promises. */
const SAMPLES_PAGE = 25

const footer = (h: H, model: Model, shown: number, total: number) => {
	const paging = pagingOf(model)
	const last = model.pages.at(-1)?.data
	const failure =
		paging === "failed" && last !== undefined && AsyncData.isFailure(last) ? last.error : undefined
	return HStack(h, { gap: "2", align: "center", className: "h-9 px-6 font-mono text-xs" }).children(
		Typography(h, { tone: "muted" }).children(
			"Showing ",
			formatNumber(shown),
			" of ",
			formatNumber(total),
		),
		paging === "more"
			? [
					TextLinkButton(h, { tone: "foreground" })
						.on("click", Message.ClickedLoadMore())
						.children(
							"Load ",
							String(
								Num.ReducerMin.combine(
									SAMPLES_PAGE,
									Num.ReducerMax.combine(Num.subtract(total, shown), 1),
								),
							),
							" more",
						),
				]
			: paging === "loading"
				? [SkeletonLine(h, { width: "24" })]
				: failure !== undefined
					? [
							ErrorState(h, {
								// Loading the next page again is always worth a try, whatever the cause.
								failure: { ...failure, recovery: "retry" },
								title: "Couldn't load more",
								variant: "quiet",
								onRetry: Message.ClickedLoadMore(),
							}),
						]
					: [],
	)
}

/** The failed calls, newest first: one open at a time, j/k move it, the end loads the next page. */
export const samplesPane = (
	h: H,
	model: Model,
	inputs: ModalInputs,
	options: Readonly<{ total: number; differences: ReadonlyMap<string, VariantDifference> | undefined }>,
) => {
	const rows = occurrencesOf(model)
	const current = currentOf(model)
	const first = model.pages[0]?.data
	const failure = first !== undefined && AsyncData.isFailure(first) ? first.error : undefined
	const isLoading = first === undefined || (!AsyncData.hasData(first) && failure === undefined)
	const body: ReadonlyArray<View.Content<Message>> =
		failure !== undefined
			? [ErrorState(h, { failure, title: "Couldn't load samples" })]
			: isLoading && rows.length === 0
				? [
						VStack(h, { gap: "1.5", className: "px-6 py-3" }).children(
							Skeleton(h, { className: "h-10" }),
							Skeleton(h, { className: "h-10" }),
							Skeleton(h, { className: "h-10" }),
						),
					]
				: rows.length === 0
					? [EmptyMessage(h).children("No samples in this window")]
					: Arr.map(rows, (row, index) =>
							sampleRow(h, model, inputs, row, {
								index,
								isOpen: index === current && !model.isSampleClosed,
								variant: options.differences?.get(row.message)?.middle,
							}),
						)
	return VStack(h, { shrink: true, className: "grow overflow-hidden" }).children(
		HStack(h, {
			gap: "4",
			align: "center",
			justify: "between",
			className: "h-12 shrink-0 border-b border-border px-6 font-mono",
		}).children(
			HStack(h, { gap: "2", align: "baseline" }).children(
				Typography(h, { size: "xs", tone: "foreground", weight: "medium" }).children("Samples"),
				Typography(h, {
					size: "2xs",
					tone: "subtle",
					numeric: true,
					className: "leading-3.5",
				}).children(
					formatNumber(options.total),
					" failed ",
					pluralize(options.total, "call"),
					" · newest first",
				),
			),
			HStack(h, { gap: "2" }).children(
				h.span.class("pr-1 text-2xs text-foreground-subtle max-md:hidden").children("j / k"),
				IconButton(
					h,
					{
						label: "Newer sample",
						variant: "outline",
						size: "icon-xs",
						isDisabled: current === 0,
						className: typographyClass({ tone: "muted", hoverTone: "foreground" }),
					},
					[Icon(h, "ChevronLeftIcon", {}).attr("aria-hidden", "true")],
				).on("click", Message.PressedModalKey({ key: "NewerSample" })),
				h.span
					.class("w-20 text-center text-xs tabular-nums text-foreground")
					.children(
						rows.length === 0 ? "0" : String(Num.increment(current)),
						" of ",
						formatNumber(options.total),
					),
				IconButton(
					h,
					{
						label: "Older sample",
						variant: "outline",
						size: "icon-xs",
						isDisabled: current >= Num.decrement(rows.length) && pagingOf(model) !== "more",
						className: typographyClass({ tone: "muted", hoverTone: "foreground" }),
					},
					[Icon(h, "ChevronRightIcon", {}).attr("aria-hidden", "true")],
				).on("click", Message.PressedModalKey({ key: "OlderSample" })),
			),
		),
		h.div
			.class("min-h-0 grow overflow-y-auto overscroll-contain")
			.children(body, rows.length > 0 ? [footer(h, model, rows.length, options.total)] : []),
	)
}

const sampleRow = (
	h: H,
	model: Model,
	inputs: ModalInputs,
	row: ToolErrorOccurrenceRow,
	options: Readonly<{ index: number; isOpen: boolean; variant: string | undefined }>,
) => {
	const time = formatTimestampInTimezone(row.timestamp, { timeZone: inputs.timeZone })
	return h.div
		.class("border-b border-border-subtle")
		.attr("data-slot", "tool-error-sample")
		.key(row.spanId)
		.children(
			h.div
				.class(
					cn(
						"group relative flex w-full items-center gap-3.5 px-6 font-mono hover:bg-surface-sunken active:bg-surface-sunken",
						options.isOpen ? "h-11" : "h-10",
					),
				)
				.children(
					Pressable(h, { label: `Sample at ${time}`, stretched: true })
						.attr("aria-expanded", options.isOpen ? "true" : "false")
						.on("click", Message.ClickedSample({ index: options.index })),
					Icon(h, options.isOpen ? "ChevronDownIcon" : "ChevronRightIcon", {
						size: 12,
						className: "shrink-0 text-muted-foreground",
					}).attr("aria-hidden", "true"),
					Typography(h, { size: "xs", tone: "foreground", className: "shrink-0" }).children(time),
					HStack(h, {
						gap: "1.5",
						align: "center",
						shrink: true,
						as: "span",
						className: "shrink text-xs",
					}).children(
						Typography(h, { tone: "subtle", className: "shrink-0" }).children("session"),
						sessionLink(h, {
							tool: inputs.tool,
							sessionId: row.sessionId,
							spanId: row.spanId,
							className: "max-w-[160px]",
						}),
					),
					h.span
						.class("hidden min-w-0 shrink truncate text-xs text-muted-foreground lg:block")
						.children(row.model === "" ? "model not recorded" : row.model),
					row.service === ""
						? []
						: [
								h.span
									.class(
										"hidden min-w-0 shrink truncate text-xs text-foreground-subtle xl:block",
									)
									.children(row.service),
							],
					options.variant === undefined || options.variant === ""
						? []
						: [
								Badge(h, {
									variant: "meta",
									size: "xs",
									className: "hidden px-1.5 md:inline-flex",
								}).children(
									"variant ",
									Typography(h, { tone: "soft" }).children(options.variant),
								),
							],
					h.span.class("grow"),
					options.isOpen || row.argumentsBytes === 0
						? []
						: [
								h.span
									.class(
										"hidden shrink-0 text-2xs tabular-nums text-foreground-subtle md:block",
									)
									.children("args ", formatBytes(row.argumentsBytes)),
							],
					h.span
						.class("w-12 shrink-0 text-right text-xs tabular-nums text-foreground-soft")
						.children(formatDurationNs(row.durationNs)),
					TextLink(h, {
						// The call's own timestamp narrows the trace read to one partition.
						href: `${hrefOf(AppRoute.Trace({ traceId: row.traceId, search: {} }))}${orderedSearch(
							[
								["spanId", row.spanId],
								["t", formatWarehouseDateTime(row.timestamp)],
							],
						)}`,
						tone: "muted",
						size: "2xs",
						className: "relative shrink-0 gap-1.5",
					}).children(
						"Open trace",
						Icon(h, "ExternalLinkIcon", { size: 12 }).attr("aria-hidden", "true"),
					),
				),
			options.isOpen ? [sampleBody(h, model, row)] : [],
		)
}

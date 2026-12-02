// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The sessions list: the column header and the virtual window's rows, absolutely placed, its
 * loading skeleton, and the Mounts that report the window and the end of the list.
 */
import { Mount, type View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { countLabel, pluralize } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Icon } from "@maple/views/kit/Icon"
import { Pressable } from "@maple/views/kit/Pressable"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { Spaced } from "@maple/views/kit/Spaced"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Effect, Queue, Stream, String as Str } from "effect"
import type { SessionListItem } from "../../../page/replays/kit/session-row"
import { SESSION_TAG_DOTS, SESSION_TAG_LABELS } from "../../../page/replays/kit/session-tags"
import {
	KEYS_ATTRIBUTE,
	keysValue,
	virtualizeSessions,
	type VirtualWindow,
} from "../../../page/replays/kit/virtualize"
import { COLUMNS, ColumnHeader, SessionListRow, type SessionsListOptions } from "./SessionListRow"

/** The virtualizer over the page scroller: the rows to render and where. */
export const VirtualizeSessions = Mount.makeStream("VirtualizeReplaysList", {}, (list: HTMLElement) =>
	virtualizeSessions(list, (window) => window),
)

/** The 1px marker under the list came within 400 px of the viewport. */
export const WatchListEnd = Mount.makeStream("WatchReplaysListEnd", {}, (element: HTMLElement) =>
	Stream.callback<void>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const observer = new IntersectionObserver(
					(entries) => {
						if (entries[0]?.isIntersecting === true) Queue.offerUnsafe(queue, undefined)
					},
					{ rootMargin: "400px 0px" },
				)
				observer.observe(element)
				return observer
			}),
			(observer) => Effect.sync(() => observer.disconnect()),
		).pipe(Effect.flatMap(() => Effect.never)),
	),
)

const DisclosureChevron = <M>(h: Html.H<M>, isOpen: boolean, size: number) =>
	Icon(h, "ChevronRightIcon", {
		size,
		className: cn("shrink-0 transition-transform", isOpen && "rotate-90"),
	}).attr("aria-hidden", "true")

/** Stands in for a run of low-signal sessions. */
const QuietRunRow = <M>(h: Html.H<M>, item: Extract<SessionListItem, { kind: "quiet" }>, onToggle: M) =>
	Pressable(h, {
		className:
			"flex w-full items-center gap-3 border-b border-border bg-surface-sunken px-3 py-1.5 text-left text-xs text-muted-foreground hover:bg-surface-strong active:bg-surface-strong hover:text-foreground active:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @2xl:gap-4",
	})
		.attr("aria-expanded", item.expanded ? "true" : "false")
		.on("click", onToggle)
		.children(
			Typography(h, {
				weight: "medium",
				numeric: true,
				className: "shrink-0 whitespace-nowrap",
			}).children(countLabel(item.count, "low-signal session")),
			HStack(h, { gap: "3", align: "center", shrink: true, as: "span", className: "overflow-hidden" })
				.attr("title", item.summary)
				.children(
					Arr.map(item.tiers, ({ tag, count }) =>
						HStack(h, { gap: "1.5", as: "span", className: "shrink-0" }).children(
							StatusDot(h, { tone: "custom", className: SESSION_TAG_DOTS[tag] }),
							Typography(h, { numeric: true }).children(String(count)),
							" ",
							pluralize(count, Str.toLowerCase(SESSION_TAG_LABELS[tag])),
						),
					),
				),
			HStack(h, { gap: "1", align: "center", as: "span", className: "ml-auto shrink-0" }).children(
				item.expanded ? "Hide" : "Show",
				DisclosureChevron(h, item.expanded, 14),
			),
		)

/** The virtualizer's item key. */
export const itemKey = (item: SessionListItem): string =>
	item.kind === "quiet" ? `quiet:${item.key}` : item.session.sessionId

/** The column header and the window's rows; `onWindow` maps each window the virtualizer reports. */
export const SessionsList = <M>(
	h: Html.H<M>,
	options: SessionsListOptions<M>,
	virtual: Readonly<{ window: VirtualWindow; onWindow: (window: VirtualWindow) => M }>,
	footer: View.Children<M> = [],
) =>
	h.div.class("@container").children(
		ColumnHeader(h),
		h.div
			.class("relative w-full")
			.attr(`data-${KEYS_ATTRIBUTE}`, keysValue(Arr.map(options.items, itemKey)))
			.attr("style", `height: ${virtual.window.totalSize}px`)
			.onMount(VirtualizeSessions().pipe(Mount.map(virtual.onWindow)))
			.children(
				Arr.flatMap(virtual.window.rows, (row) => {
					const item = options.items[row.index]
					if (item === undefined) return []
					return [
						h.div
							.key(itemKey(item))
							.attr("data-index", String(row.index))
							.class("absolute top-0 left-0 w-full")
							.attr(
								"style",
								`transform: translateY(${row.start - virtual.window.scrollMargin}px)`,
							)
							.children(
								item.kind === "quiet"
									? QuietRunRow(h, item, options.onToggleRun(item.key))
									: SessionListRow(h, options, item.session, item.lowSignal),
							),
					]
				}),
			),
		footer,
	)

const SKELETON_NAME_WIDTHS = ["w-40", "w-28", "w-48", "w-32", "w-36", "w-24", "w-44", "w-32"]

/** The loading list: same header, columns and row height. */
export const SessionsListSkeleton = <M>(h: Html.H<M>, rows = 8) =>
	h.div
		.class("@container")
		.attr("aria-busy", "true")
		.children(
			ColumnHeader(h),
			Arr.makeBy(rows, (i) =>
				HStack(h, {
					gap: "3",
					align: "center",
					className: "h-[65px] border-b border-border px-3 @2xl:gap-4",
				}).children(
					Spaced(h, { space: "2", fill: true }).children(
						Skeleton(h, {
							className: cn("h-3.5", SKELETON_NAME_WIDTHS[i % SKELETON_NAME_WIDTHS.length]),
						}),
						Skeleton(h, { className: "h-3 w-56 max-w-full" }),
					),
					h.span.class(COLUMNS.org).children(Skeleton(h, { className: "h-5 w-24 rounded-md" })),
					h.span.class(COLUMNS.tags).children(Skeleton(h, { className: "h-5 w-20 rounded-md" })),
					h.span.class(COLUMNS.activity).children(Skeleton(h, { className: "h-3 w-full" })),
					h.span.class(COLUMNS.device).children(Skeleton(h, { className: "h-3.5 w-14" })),
					h.span.class(COLUMNS.signals).children(Skeleton(h, { className: "h-3.5 w-20" })),
					h.span.class(COLUMNS.time).children(Skeleton(h, { className: "h-3 w-14" })),
				),
			),
		)

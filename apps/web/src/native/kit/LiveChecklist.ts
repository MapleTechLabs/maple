// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { Spinner } from "@maple/views/kit/Spinner"
import { Array as Arr } from "effect"
import type { CheckState } from "../../page/kit/connect-flow"

// Go live's checklist (Effect UI), as `page/kit/connect-flow`'s `liveChecklist`: access works,
// resources found, first data, and that leaving is safe.

export type { CheckState } from "../../page/kit/connect-flow"

export type CheckRow<M> = Readonly<{
	state: CheckState
	title: string
	detail?: View.Content<M> | string | null
	meta?: View.Content<M> | string | null
	/** Under the detail: a progress bar, per-signal marks, a fix. */
	extra?: View.Content<M>
}>

const CHECK_ICON = {
	done: { name: "CircleCheckIcon", className: "text-severity-info" },
	active: { name: "ArrowRightIcon", className: "text-primary" },
	pending: { name: "CircleIcon", className: "text-muted-foreground" },
	waiting: { name: "ClockIcon", className: "text-muted-foreground" },
	skipped: { name: "MinusIcon", className: "text-muted-foreground" },
	failed: { name: "CircleWarningIcon", className: "text-severity-error" },
} satisfies Record<Exclude<CheckState, "working">, { name: IconName; className: string }>

const CheckGlyph = <M>(h: Html.H<M>, state: CheckState) =>
	state === "working"
		? Spinner(h, "text-primary", 16)
		: Icon(h, CHECK_ICON[state].name, { size: 16, className: CHECK_ICON[state].className })

/** A row's state as words: the glyph is hidden from assistive technology, so this is what it reads. */
const CHECK_STATE_LABEL = {
	done: "done",
	working: "in progress",
	active: "in progress",
	pending: "not started",
	waiting: "waiting",
	skipped: "skipped",
	failed: "needs attention",
} satisfies Record<CheckState, string>

/** What a screen reader hears when polling moves a row: counts only, so ticking times stay quiet. */
const checklistSummary = (rows: ReadonlyArray<Readonly<{ state: CheckState }>>): string => {
	const done = Arr.filter(rows, (row) => row.state === "done").length
	const failed = Arr.filter(rows, (row) => row.state === "failed").length
	return `${done} of ${rows.length} checks done${failed === 0 ? "" : `, ${failed} ${failed === 1 ? "needs" : "need"} attention`}.`
}

const QUIET = new Set<CheckState>(["pending", "waiting", "skipped"])

const Row = <M>(h: Html.H<M>, row: CheckRow<M>) =>
	h.li
		.attrs({
			class: "flex gap-3 border-t border-border-subtle px-5 py-3 first:border-t-0",
			"data-state": row.state,
		})
		.children(
			h.span.class("mt-0.5 shrink-0").children(CheckGlyph(h, row.state)),
			h.div
				.class("flex min-w-0 flex-1 flex-col gap-1")
				.children(
					h.span
						.class(cn("text-sm", QUIET.has(row.state) && "text-muted-foreground"))
						.children(
							row.title,
							h.span.class("sr-only").children(`, ${CHECK_STATE_LABEL[row.state]}`),
						),
					row.detail != null &&
						h.span
							.class("text-xs text-muted-foreground [overflow-wrap:anywhere]")
							.children(row.detail),
					row.extra,
				),
			row.meta != null &&
				h.span.class("shrink-0 text-xs text-muted-foreground tabular-nums").children(row.meta),
		)

export type LiveChecklistOptions<M> = Readonly<{
	title?: string
	meta?: View.Content<M> | string
	/** A line under the title: where the whole list stands. */
	summary?: View.Content<M> | string
	rows: ReadonlyArray<CheckRow<M>>
	/** The source exists, so leaving is safe: "Saved as a source. Safe to leave; sync keeps running." */
	saved?: string
}>

/** Go live's one card: access works, resources found, first data, and that leaving is safe. */
export const LiveChecklist = <M>(h: Html.H<M>, options: LiveChecklistOptions<M>) =>
	h.section
		.attrs({
			class: "flex flex-col rounded-md border border-border bg-card",
			"aria-label": options.title ?? "Going live",
		})
		.children(
			h.header
				.class("flex items-center justify-between gap-2 px-5 pt-4 pb-2")
				.children(
					h.h2.class("text-sm font-medium").children(options.title ?? "Going live"),
					options.meta !== undefined &&
						h.span.class("text-xs text-muted-foreground").children(options.meta),
				),
			// Announced too: a summary can change with no row changing (a run that expired unreported).
			options.summary !== undefined &&
				h.p
					.attrs({ class: "px-5 pb-2 text-sm text-muted-foreground", "aria-live": "polite" })
					.children(options.summary),
			h.p
				.attrs({ class: "sr-only", "aria-live": "polite", "aria-atomic": "true" })
				.children(checklistSummary(options.rows)),
			h.ol.class("flex flex-col").children(...Arr.map(options.rows, (row) => Row(h, row))),
			options.saved !== undefined &&
				h.p
					.class(
						"flex items-center gap-2 border-t border-border-subtle px-5 py-3 text-xs text-muted-foreground",
					)
					.children(
						Icon(h, "ShieldCheckIcon", { size: 14, className: "shrink-0 text-severity-info" }),
						options.saved,
					),
		)

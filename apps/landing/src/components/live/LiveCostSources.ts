// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Schema } from "effect"
import { makeStaticIsland } from "../../effect-island/island"
import {
	COST_SOURCES,
	type CostSource,
	PLANNED_COST_SOURCES,
	type PlannedCostSource,
} from "../../lib/cost-sources"
import type { Html } from "@effect/ui/html"
import { Icon } from "@maple/views/kit/Icon"

// The cost sources Maple reads, one tile each, and under them the planned ones by mark and name.
// The facts are `lib/cost-sources.ts`; the labels are prose, so the section passes them translated.

const Props = Schema.Struct({
	availableLabel: Schema.String,
	plannedLabel: Schema.String,
	docsLabel: Schema.String,
})
type Props = typeof Props.Type

type H = Html.H<never>

const mark = (h: H, source: Pick<CostSource, "icon" | "iconClassName">) =>
	h.span
		.class(
			"inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-bg-elevated",
		)
		.children(Icon(h, source.icon, { size: 16, className: cn("shrink-0", source.iconClassName) }))

const fact = (h: H, key: string, value: string) =>
	h.div
		.class("flex items-baseline justify-between gap-4 py-1.5")
		.children(
			h.dt.class("shrink-0 text-fg-muted").children(key),
			h.dd.class("min-w-0 text-right text-fg").children(value),
		)

const tile = (h: H, source: CostSource, docsLabel: string) =>
	h.li
		.class("flex flex-col bg-bg p-5")
		.key(source.name)
		.children(
			h.div
				.class("flex items-center gap-3")
				.children(
					mark(h, source),
					h.h3.class("text-[15px] font-medium text-fg").children(source.name),
				),
			h.dl
				.class("mt-4 divide-y divide-border border-y border-border font-mono text-[11px]")
				.children(
					fact(h, "reads", source.reads),
					fact(h, "splits.by", source.splitsBy),
					fact(h, "added.with", source.addedWith),
					fact(h, "history", source.history),
				),
			source.docs === undefined
				? []
				: [
						h.a
							.class("mt-4 inline-flex w-fit text-[13px] text-fg-muted hover:text-fg")
							.attr("href", source.docs)
							.children(`${source.name} ${docsLabel}`),
					],
		)

const plannedTile = (h: H, source: PlannedCostSource) =>
	h.li
		.class("flex items-center gap-3 bg-bg px-5 py-4")
		.key(source.name)
		.children(
			mark(h, source),
			h.div
				.class("min-w-0")
				.children(
					h.h3.class("truncate text-[15px] font-medium text-fg").children(source.name),
					h.p.class("font-mono text-[11px] text-fg-muted").children(source.kind),
				),
		)

const GRID =
	"grid gap-px overflow-hidden rounded-xl border border-border bg-border sm:grid-cols-2 lg:grid-cols-4"

const label = (h: H, text: string, count: number, className?: string) =>
	h.p
		.class(cn("mb-4 flex items-baseline gap-2 text-[13px] font-medium text-fg", className))
		.children(
			text,
			h.span.class("font-mono text-[11px] font-normal text-fg-muted").children(String(count)),
		)

const view = (model: Props, h: H) =>
	h.div(
		label(h, model.availableLabel, COST_SOURCES.length),
		h.ul.class(GRID).children(Arr.map(COST_SOURCES, (source) => tile(h, source, model.docsLabel))),
		label(h, model.plannedLabel, PLANNED_COST_SOURCES.length, "mt-12"),
		h.ul.class(GRID).children(Arr.map(PLANNED_COST_SOURCES, (source) => plannedTile(h, source))),
	)

export const LiveCostSources = makeStaticIsland({ name: "LiveCostSources", Props, view })

/** The filter rail of the Local traces list: root-span facets, or the span-scope notice. */
import type { Html } from "effect/ui/html"
import { getServiceColor } from "@maple/ui/lib/colors"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { FilterSection, SingleCheckboxFilter } from "@maple/views/kit/filters/FilterSection"
import { FilterSidebarBody, FilterSidebarHeader } from "@maple/views/kit/filters/FilterSidebar"
import { RangeFilterSection } from "@maple/views/kit/filters/RangeFilterSection"
import { Typography } from "@maple/views/kit/Typography"
import type { RangePreset } from "@maple/views/kit/filters/range-distribution"
import { formatValue } from "@maple/views/kit/filters/range-format"
import { Number as Num, Option } from "effect"
import { FilterRailFrame } from "../../kit/Placeholders"
import { type FacetParam, type LocalTracesModel, LocalTracesMessage } from "./def"
import type { TraceFilters } from "./filters"
import type { DurationStats, FacetOption, TraceFacets } from "./rows"

type H = Html.H<LocalTracesMessage>

const toSections = (message: Parameters<typeof LocalTracesMessage.GotFilterSections>[0]["message"]) =>
	LocalTracesMessage.GotFilterSections({ message })

/** p50 and p95 presets from the facet stats, then "> 1s". */
const durationPresets = (maybeStats: Option.Option<DurationStats>): ReadonlyArray<RangePreset> => {
	const stats = Option.getOrNull(maybeStats)
	const p50 = Num.round(stats?.p50DurationMs ?? 0, 0)
	const p95 = Num.round(stats?.p95DurationMs ?? 0, 0)
	return [
		...(stats !== null && stats.p50DurationMs > 0
			? [{ key: "p50", label: "> p50", value: formatValue(p50, "ms"), min: p50 }]
			: []),
		...(stats !== null && stats.p95DurationMs > 0
			? [{ key: "p95", label: "> p95", value: formatValue(p95, "ms"), min: p95 }]
			: []),
		{ key: "1s", label: "> 1s", min: 1000 },
	]
}

/** Single-select facet: the list query takes one value per dimension. */
const Facet = (
	h: H,
	model: LocalTracesModel,
	title: string,
	param: FacetParam,
	options: ReadonlyArray<FacetOption>,
	selected: string | undefined,
	extra: Readonly<{ isSearchable?: boolean; colorOf?: (name: string) => string }> = {},
) =>
	FilterSection(h, {
		title,
		options,
		selected: selected ? [selected] : [],
		isSearchable: extra.isSearchable ?? false,
		...Option.match(Option.fromUndefinedOr(extra.colorOf), {
			onNone: () => undefined,
			onSome: (colorOf) => ({ colorOf }),
		}),
		sections: model.sections,
		toSectionsMessage: toSections,
		onToggle: (name) => LocalTracesMessage.ToggledFacetOption({ param, name }),
	})

/** Span scope: facets are off, the only filter is "Errored spans only". */
const SpanScopeRail = (h: H, filters: TraceFilters) =>
	FilterRailFrame(h, {}).children(
		FilterSidebarHeader(h, { title: "Span search", onClear: LocalTracesMessage.ClickedClearFilters() }),
		...FilterSidebarBody(h, "traces-span-filters", [
			Typography(h, { as: "p", size: "xs", tone: "muted", className: "py-1" }).children(
				"Matching any span in a trace, not only its root. Root-span facets are off in this mode.",
			),
			SingleCheckboxFilter(h, {
				title: "Errored spans only",
				isChecked: filters.errorsOnly,
				onToggle: LocalTracesMessage.ToggledErrorsOnly(),
			}),
			Button(h, { variant: "outline", size: "sm", className: "mt-2 w-full" }, [
				"Filter root spans instead",
			]).on("click", LocalTracesMessage.ClickedExitSpanScope()),
		]),
	)

export const TracesRail = (
	h: H,
	model: LocalTracesModel,
	options: Readonly<{
		filters: TraceFilters
		facets: TraceFacets | null
		facetsFailure?: LoadFailure | null | undefined
		isWaiting: boolean
		activeFilterCount: number
		durationDraft: Readonly<{ min: string; max: string }>
	}>,
) => {
	const { filters, facets, facetsFailure = null } = options
	if (filters.scope === "spans") return SpanScopeRail(h, filters)
	return FilterRailFrame(h, { isWaiting: options.isWaiting }).children(
		FilterSidebarHeader(
			h,
			options.activeFilterCount > 0 ? { onClear: LocalTracesMessage.ClickedClearFilters() } : {},
		),
		...FilterSidebarBody(h, "traces-filters", [
			SingleCheckboxFilter(h, {
				title: "Has error",
				isChecked: filters.errorsOnly,
				onToggle: LocalTracesMessage.ToggledErrorsOnly(),
				...(facets !== null && { count: facets.errorCount }),
			}),
			...(facetsFailure !== null
				? [
						ErrorState(h, {
							failure: facetsFailure,
							title: "Couldn't load filters",
							variant: "inline",
							onRetry: LocalTracesMessage.ClickedRefresh(),
						}),
					]
				: [
						Facet(h, model, "Environment", "env", facets?.deploymentEnvs ?? [], filters.env),
						Facet(h, model, "Namespace", "ns", facets?.namespaces ?? [], filters.ns, {
							isSearchable: true,
						}),
						Facet(h, model, "Service", "service", facets?.services ?? [], filters.service, {
							isSearchable: true,
							colorOf: getServiceColor,
						}),
						Facet(h, model, "Root span", "span", facets?.spanNames ?? [], filters.span, {
							isSearchable: true,
						}),
					]),
			RangeFilterSection(h, {
				title: "Duration",
				unit: "ms",
				minValue: filters.minDurationMs,
				maxValue: filters.maxDurationMs,
				draft: options.durationDraft,
				presets: durationPresets(facets === null ? Option.none() : facets.maybeDurationStats),
				ids: {
					panel: "traces-duration-panel",
					min: "traces-duration-min",
					max: "traces-duration-max",
				},
				sections: model.sections,
				toSectionsMessage: toSections,
				onDraftChange: (min, max) => LocalTracesMessage.ChangedDurationDraft({ min, max }),
				onCommitDraft: LocalTracesMessage.CommittedDurationDraft(),
				onApply: (min, max) =>
					LocalTracesMessage.AppliedDuration({ min: min ?? null, max: max ?? null }),
			}),
			Facet(h, model, "HTTP method", "method", facets?.httpMethods ?? [], filters.method),
			Facet(h, model, "Status code", "status", facets?.httpStatusCodes ?? [], filters.status),
		]),
	)
}

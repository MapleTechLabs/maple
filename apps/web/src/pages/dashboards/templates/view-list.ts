import type { V2DashboardTemplate } from "@maple/domain/http/v2"
import { cn } from "@maple/ui/lib/utils"
import { ListSectionHeader, ToolbarSearch } from "../kit/list-parts"
import {
	BLANK_TEMPLATE_ID,
	CATEGORY_LABELS,
	CATEGORY_ORDER,
	type TemplateReadiness,
	templateIcon,
	templateMatches,
	widgetCountLabel,
} from "./data"
import type { ReadinessFilter } from "./data"
import { GatedControl } from "../../../kit/GatedControl"
import { TemplatesMessage } from "./messages"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import type * as Policy from "@maple/domain/policy"
import { Number as Num, Array as Arr, String as Str } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { Pressable } from "@maple/views/kit/Pressable"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"

const Message = TemplatesMessage
type Message = TemplatesMessage
type H = Html.H<Message>

/** What the list draws from: the catalogue (`null` while it loads), the search, filter and selection. */
export type ListInputs = Readonly<{
	templates: ReadonlyArray<V2DashboardTemplate> | null
	query: string
	searchDraft: string
	filter: ReadinessFilter
	selectedId: string | undefined
	grants: ReadonlyArray<Policy.Permission>
}>

const READINESS_OPTIONS = [
	{ value: "all", label: "All" },
	{ value: "ready", label: "Ready" },
	{ value: "needs-setup", label: "Needs setup" },
] as const

/** Fixed-width lanes so names, counts and statuses form columns. */
const templateRow = (
	h: H,
	template: V2DashboardTemplate,
	readiness: TemplateReadiness | undefined,
	isSelected: boolean,
) => {
	const status = readiness?.missingLabel ?? null
	return Pressable(h, {
		selectedLane: isSelected,
		className: cn(
			"flex min-h-9 w-full items-center text-left",
			!isSelected && "hover:bg-surface-sunken active:bg-surface-sunken",
		),
	})
		.attr("aria-current", isSelected ? "true" : undefined)
		.key(template.id)
		.on("click", Message.ClickedTemplate({ templateId: template.id }))
		.children(
			HStack(h, {
				gap: "2.5",
				align: "center",
				shrink: true,
				as: "span",
				className: "grow py-2 pr-4 pl-4",
			}).children(
				HStack(h, {
					as: "span",
					justify: "center",
					className: cn(
						"size-5.5 shrink-0 rounded-sm border border-border",
						isSelected ? "bg-background" : "bg-card",
					),
				}).children(
					Icon(h, templateIcon(template.id, template.category), {
						size: 12,
						className: status !== null ? "text-muted-foreground" : "text-foreground",
					}),
				),
				h.span
					.class(
						cn(
							"min-w-0 grow truncate text-sm",
							isSelected
								? typographyClass({ tone: "foreground", weight: "medium" })
								: "text-foreground",
						),
					)
					.children(template.name),
				status === null
					? []
					: [
							TruncatedText(h, {
								text: status,
								mono: true,
								className: "text-foreground-subtle max-w-31.5 shrink-0 text-right text-2xs",
							}),
						],
				h.span
					.class("text-muted-foreground w-18 shrink-0 text-right text-2xs tabular-nums")
					.children(widgetCountLabel(template)),
			),
		)
}

const filteredEmpty = (h: H, query: string) =>
	FilteredEmpty(h, {
		noun: "templates",
		title: `No templates match "${Str.trim(query)}"`,
		description: "Try a shorter term. Or start blank and add the widgets you want.",
		icon: Icon(h, "MagnifierIcon", { size: 16 }),
		onClear: Message.ChangedSearchDraft({ value: "" }),
		clearLabel: "Clear search",
		className: "py-14",
	})

const filterHidEverything = (h: H, filter: ReadinessFilter, matched: number, isSearching: boolean) =>
	Empty(h, "py-14").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(
				Icon(h, filter === "ready" ? "CircleWarningIcon" : "CircleCheckIcon", { size: 16 }),
			),
			EmptyTitle(h).children(
				filter === "ready" ? "None of these are ready yet" : "These are all ready to use",
			),
			EmptyDescription(h).children(
				matched === 1 ? "The one template" : `All ${matched} templates`,
				" ",
				isSearching ? "matching your search" : "here",
				" ",
				filter === "ready"
					? matched === 1
						? "still needs setup."
						: "still need setup."
					: "can already draw your data.",
			),
		),
		Button(h, { variant: "outline", size: "sm" }, ["Show all templates"]).on(
			"click",
			Message.ChangedFilter({ filter: "all" }),
		),
	)

/** The ready group, then the gated ones by category. */
const groups = (
	h: H,
	inputs: ListInputs,
	ready: ReadonlyArray<V2DashboardTemplate>,
	needsSetup: ReadonlyArray<V2DashboardTemplate>,
	readiness: ReadonlyMap<string, TemplateReadiness>,
	isReadinessKnown: boolean,
): ReadonlyArray<View.Content<Message>> => {
	const row = (template: V2DashboardTemplate) =>
		templateRow(h, template, readiness.get(template.id), template.id === inputs.selectedId)
	const byCategory = Arr.filter(
		Arr.map(CATEGORY_ORDER, (category) => ({
			category,
			templates: Arr.filter(needsSetup, (template) => template.category === category),
		})),
		(group) => group.templates.length > 0,
	)
	return [
		...(ready.length === 0
			? []
			: [
					// Until the data check answers, nothing is known to be ready: just count the templates.
					ListSectionHeader(h, {
						title: isReadinessKnown ? "Ready for your data" : "Templates",
						count: ready.length,
						accent: isReadinessKnown,
						className: "px-4 pt-4",
					}),
					...Arr.map(ready, row),
				]),
		...(needsSetup.length === 0
			? []
			: [
					ListSectionHeader(h, {
						title: "Needs setup",
						count: needsSetup.length,
						note: "these would render empty today",
						className: cn("px-4 pt-4", ready.length > 0 && "mt-2 border-t border-border pt-6"),
					}),
					...Arr.map(byCategory, ({ category, templates }) =>
						h.div
							.key(category)
							.children(
								h.div
									.class("text-foreground-subtle pt-3.5 pr-4 pb-1 pl-12.5 text-2xs")
									.children(CATEGORY_LABELS.get(category) ?? category),
								Arr.map(templates, row),
							),
					),
				]),
	]
}

export const templateList = (
	h: H,
	inputs: ListInputs,
	readiness: ReadonlyMap<string, TemplateReadiness>,
	isReadinessKnown: boolean,
) => {
	const isLoading = inputs.templates === null
	const listed = Arr.filter(inputs.templates ?? [], (template) => template.id !== BLANK_TEMPLATE_ID)
	const searched = Arr.filter(listed, (template) => templateMatches(template, inputs.query))
	const isReady = (template: V2DashboardTemplate) => readiness.get(template.id)?.ready !== false
	const ready = inputs.filter === "needs-setup" ? [] : Arr.filter(searched, isReady)
	const needsSetup = inputs.filter === "ready" ? [] : Arr.filter(searched, (template) => !isReady(template))
	const isSearching = Str.trim(inputs.query).length > 0
	const isNothingMatched = !isLoading && searched.length === 0
	const isFilterHidingAll =
		!isLoading && searched.length > 0 && Num.sum(ready.length, needsSetup.length) === 0
	return VStack(h, { className: "min-h-0 overflow-hidden" }).children(
		HStack(h, {
			justify: "between",
			gap: "2.5",
			className: "border-b px-4 py-3 shrink-0 flex-nowrap",
		}).children(
			ToolbarSearch(h, {
				id: "templates-search",
				draft: inputs.searchDraft,
				placeholder: "Search templates…",
				className: "min-w-0 grow",
				onInput: (value) => Message.ChangedSearchDraft({ value }),
			}),
			SegmentedSelect(h, {
				options: READINESS_OPTIONS,
				value: inputs.filter,
				onChange: (filter) => Message.ChangedFilter({ filter }),
				ariaLabel: "Filter templates by readiness",
				size: "sm",
				className: "shrink-0",
			}),
		),
		isSearching && !isLoading
			? [
					HStack(h, {
						gap: "2",
						align: "center",
						className: "shrink-0 border-b border-border px-4 py-2 text-2xs",
					}).children(
						Typography(h, { tone: "foreground", numeric: true }).children(
							String(searched.length),
						),
						Typography(h, { tone: "muted" }).children(
							"of ",
							String(listed.length),
							" match name, description or tag",
						),
					),
				]
			: [],
		h.div.class("min-h-0 grow overflow-y-auto").children(
			isLoading
				? [
						SkeletonList(h, {
							rows: 8,
							rowClassName: "h-7 rounded-sm",
							gap: "2",
							className: "p-4",
						}),
					]
				: isNothingMatched
					? [filteredEmpty(h, inputs.query)]
					: isFilterHidingAll
						? [filterHidEverything(h, inputs.filter, searched.length, isSearching)]
						: [
								...groups(h, inputs, ready, needsSetup, readiness, isReadinessKnown),
								// Pads the list by its own height and fades rows into the footer as they scroll under.
								h.div
									.class(
										"pointer-events-none sticky bottom-0 h-6 bg-linear-to-t from-background to-transparent",
									)
									.attr("aria-hidden", "true"),
							],
		),
		GatedControl(h, inputs, "dashboards:edit", (isDisabled) =>
			Pressable(h, {
				isDisabled,
				className:
					"flex w-full shrink-0 items-center gap-2.5 border-t border-border bg-sidebar py-3 pr-4 pl-4 text-left hover:bg-surface-sunken active:bg-surface-sunken",
			})
				.on("click", Message.ClickedCreate({ templateId: BLANK_TEMPLATE_ID }))
				.children(
					HStack(h, {
						align: "center",
						justify: "center",
						as: "span",
						className: "size-5.5 shrink-0 rounded-sm border border-input border-dashed",
					}).children(Icon(h, "PlusIcon", { size: 12, className: "text-muted-foreground" })),
					HStack(h, {
						align: "baseline",
						shrink: true,
						as: "span",
						className: "grow gap-2",
					}).children(
						Typography(h, { size: "sm", tone: "foreground" }).children("Blank dashboard"),
						Typography(h, { size: "2xs", tone: "muted" }).children("start from nothing"),
					),
					Icon(h, "ArrowRightIcon", { size: 14, className: "text-muted-foreground shrink-0" }),
				),
		),
	)
}

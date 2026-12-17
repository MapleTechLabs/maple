// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatNumber } from "@maple/domain/format"
import { countLabel } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, String as Str, Option } from "effect"
import { badgeVariants } from "../badge.styles"
import { collapsiblePanelStyles } from "../collapsible.styles"
import { emptyMessageStyles } from "../empty.styles"
import { eyebrowVariants } from "../eyebrow.styles"
import { type FilterOption, visibleFilterOptions } from "./filter-section.helpers"
import type { IconName } from "../icons.generated"
import { Button } from "../Button"
import { Checkbox, labelId } from "../Checkbox"
import { Badge } from "../Display"
import { Icon } from "../Icon"
import { Label } from "../Label"
import { SearchInput } from "../SearchInput"
import { styleText } from "../style-text"
import { tooltipTrigger } from "../TooltipTrigger"
import { FilterSectionsMessage, type FilterSectionsModel, sectionOf } from "./FilterSections"

// A filter rail section of checkbox values (Effect UI), as `../../ui/filters/filter-section` draws
// it: searchable when long, tri-state with Only and Exclude when the page excludes values.
// Alt+click on a label toggles the exclusion through the root's `altClickExclude` (`data-alt-exclude`).

export type { FilterOption } from "./filter-section.helpers"

export type FilterSectionConfig<M> = Readonly<{
	title: string
	options: ReadonlyArray<FilterOption>
	selected: ReadonlyArray<string>
	/** Values filtered out; with `onExclude` the section is tri-state and rows get Only / Exclude. */
	excluded?: ReadonlyArray<string> | undefined
	isSearchable?: boolean | undefined
	maxVisible?: number | undefined
	defaultOpen?: boolean | undefined
	sections: FilterSectionsModel
	toSectionsMessage: (message: FilterSectionsMessage) => M
	/** The checkbox was toggled: include it, or drop it from both lists. */
	onToggle: (name: string) => M
	onOnly?: ((name: string) => M) | undefined
	onExclude?: ((name: string) => M) | undefined
	/** A swatch before the label (the service colour for services). */
	colorOf?: ((name: string) => string | undefined) | undefined
	/** A mark before the label (browser, device, vendor), tinted by `getOptionIconColor`. */
	getOptionIcon?: ((name: string) => IconName | undefined) | undefined
	getOptionIconColor?: ((name: string) => string | undefined) | undefined
	/** An already-built node in the same slot (a tag dot, a favicon). */
	renderOptionIcon?: ((name: string) => View.Content<M> | undefined) | undefined
	getOptionLabel?: ((name: string) => string) | undefined
	/** The label's `title` when it is more than the label. */
	getOptionDescription?: ((name: string) => string | undefined) | undefined
	showCounts?: boolean | undefined
	/** How a row's count reads (an amount of money); a compact number when absent. */
	formatCount?: ((count: number) => string) | undefined
	/** The info mark beside the title, this text in its tooltip. */
	description?: string | undefined
	/** A row action that makes one row a threshold ("WARN and above"), beside Only and Exclude. */
	threshold?: FilterThreshold<M> | undefined
}>

export type FilterThreshold<M> = Readonly<{
	/** The action's text on a hovered row. */
	text: string
	/** A row's action: what it does and its message, or none when the row cannot be a threshold. */
	actionOf: (name: string) => Readonly<{ label: string; onPick: M }> | undefined
	/** The words after the threshold row's label ("and above"). */
	suffix: string
	isThreshold: (name: string) => boolean
	/** Rows the threshold leaves out: drawn faded. */
	isBelow: (name: string) => boolean
	/** What the collapsed section shows for the threshold ("WARN+"). */
	collapsedLabel: string | undefined
}>

/** The `tag` badge as a button, transparent until the row is hovered; chain `.on("click", message)`. */
const PRESSED_ACTION_CLASS = {
	exclude:
		"bg-destructive-a2 text-destructive [button&]:hover:bg-destructive-a3 [button&]:active:bg-destructive-a3 [button&]:hover:text-destructive [button&]:active:text-destructive",
	threshold:
		"bg-primary-a2 text-primary [button&]:hover:bg-primary-a3 [button&]:active:bg-primary-a3 [button&]:hover:text-primary [button&]:active:text-primary",
} as const

const RowAction = <M>(
	h: Html.H<M>,
	text: string,
	labelText: string,
	isPressed: boolean | undefined,
	tone: keyof typeof PRESSED_ACTION_CLASS = "exclude",
) =>
	h.button
		.attrs({
			"aria-label": labelText,
			"aria-pressed": Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(isPressed), (pressed) => (pressed ? "true" : "false")),
			),
			class: cn(
				badgeVariants({
					variant: "tag",
					className: cn(isPressed === true ? PRESSED_ACTION_CLASS[tone] : "bg-transparent"),
				}),
			),
			"data-slot": "badge",
			title: labelText,
			"data-filter-exclude": text === "Exclude" ? "" : undefined,
			type: "button",
		})
		.children(text)

const CountText = <M>(
	h: Html.H<M>,
	option: FilterOption,
	isTriState: boolean,
	format: (count: number) => string = formatNumber,
) =>
	h.span
		.attrs({
			class: cn(
				"text-xs text-muted-foreground tabular-nums transition-opacity",
				isTriState &&
					"group-hover/option:opacity-0 group-focus-within/option:opacity-0 pointer-coarse:opacity-0",
			),
			title: option.count.toLocaleString("en-US"),
		})
		.children(format(option.count))

/** The info mark beside a filter's title, its description in a tooltip. */
export const FilterDescriptionMark = <M>(h: Html.H<M>, title: string, description: string) =>
	h.span
		.attrs({
			"aria-label": `About ${title}`,
			...tooltipTrigger(description),
			class: "inline-flex shrink-0 text-foreground-faint hover:text-muted-foreground active:text-muted-foreground",
			"data-base-ui-tooltip-trigger": "",
			"data-slot": "tooltip-trigger",
			tabindex: "0",
		})
		.children(Icon(h, "CircleInfoIcon", { className: "size-3" }))

const Swatch = <M>(h: Html.H<M>, color: string | undefined, isExcluded: boolean) =>
	color !== undefined &&
	color !== "" &&
	h.span.attrs({
		class: cn("size-2.5 rounded-dot [corner-shape:squircle] shrink-0", isExcluded && "opacity-40"),
		style: styleText({ "background-color": color }),
	})

/** `getOptionIcon` / `getOptionIconColor`: a brand mark before the label. */
const OptionIcon = <M>(h: Html.H<M>, config: FilterSectionConfig<M>, name: string, isExcluded: boolean) => {
	const iconName = config.getOptionIcon?.(name)
	if (iconName !== undefined) {
		const color = config.getOptionIconColor?.(name)
		return Icon(h, iconName, {
			className: cn("size-3.5 shrink-0", isExcluded && "opacity-40"),
			style: Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(color), (color) => ({
					"--model-brand": color,
					color: "var(--model-brand)",
				})),
			),
		})
	}
	return config.renderOptionIcon?.(name) ?? false
}

const ROW_ACTIONS_CLASS =
	"pointer-events-none absolute inset-y-0 right-0 flex items-center gap-1 bg-background opacity-0 transition-opacity before:pointer-events-none before:absolute before:inset-y-0 before:right-full before:w-6 before:bg-linear-to-r before:from-transparent before:to-background group-hover/option:pointer-events-auto group-hover/option:opacity-100 group-focus-within/option:pointer-events-auto group-focus-within/option:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100"

const OptionRow = <M>(h: Html.H<M>, config: FilterSectionConfig<M>, option: FilterOption) => {
	const excluded = config.excluded ?? []
	const isExcluded = excluded.includes(option.name)
	const inputId = `${config.title}-${option.name}`
	const text = config.getOptionLabel?.(option.name) ?? option.name
	const optionLabel = isExcluded ? `${text} (excluded)` : text
	const title = isExcluded ? optionLabel : (config.getOptionDescription?.(option.name) ?? text)
	const isTriState = config.onExclude !== undefined
	const { onOnly, onExclude, threshold } = config
	const thresholdAction = threshold?.actionOf(option.name)
	const isThreshold = threshold?.isThreshold(option.name) ?? false
	const isBelow = threshold?.isBelow(option.name) ?? false
	// Keyed by name: a reorder (selected first) moves the focused row with it.
	return h.div
		.key(option.name)
		.attrs({
			class: cn("group/option flex items-center gap-2", isBelow && "opacity-45"),
			"data-excluded": isExcluded ? "" : undefined,
			"data-threshold": isThreshold ? "" : undefined,
			"data-below-threshold": isBelow ? "" : undefined,
		})
		.children(
			...Checkbox(h, {
				id: `${inputId}-checkbox`,
				inputId,
				isChecked: config.selected.includes(option.name) || isExcluded,
				onToggle: config.onToggle(option.name),
				isIndeterminate: isExcluded,
				ariaLabel: optionLabel,
				className: cn(
					isExcluded &&
						"border-destructive-a4 [&_[data-slot=checkbox-indicator]]:bg-destructive-a2 [&_[data-slot=checkbox-indicator]]:text-destructive",
				),
			}),
			Label(h, {
				className: cn(
					"flex-1 min-w-0 flex items-center gap-1.5 cursor-pointer text-xs font-normal sm:text-xs",
					isExcluded
						? "text-foreground-subtle line-through decoration-1 decoration-muted-foreground/50"
						: "text-foreground",
				),
			})
				.attrs({
					for: inputId,
					id: labelId(inputId),
					title,
					"data-alt-exclude": isTriState ? "" : undefined,
				})
				.children(
					Swatch(h, config.colorOf?.(option.name), isExcluded),
					OptionIcon(h, config, option.name, isExcluded),
					h.span.class("truncate").children(text),
					threshold !== undefined &&
						isThreshold &&
						h.span.class("shrink-0 text-muted-foreground").children(threshold.suffix),
				),
			h.span
				.class("relative flex shrink-0 items-center justify-end")
				.children(
					config.showCounts !== false && CountText(h, option, isTriState, config.formatCount),
					onExclude !== undefined &&
						h.span
							.class(ROW_ACTIONS_CLASS)
							.children(
								threshold !== undefined &&
									thresholdAction !== undefined &&
									RowAction(
										h,
										threshold.text,
										thresholdAction.label,
										isThreshold,
										"threshold",
									).on("click", thresholdAction.onPick),
								onOnly !== undefined &&
									RowAction(h, "Only", `Show only ${text}`, undefined).on(
										"click",
										onOnly(option.name),
									),
								RowAction(
									h,
									"Exclude",
									isExcluded ? `Stop excluding ${text}` : `Exclude ${text}`,
									isExcluded,
								).on("click", onExclude(option.name)),
							),
				),
		)
}

/** The collapsed trigger's badges: the threshold, how many are included, and (in red) excluded. */
const CollapsedBadges = <M>(
	h: Html.H<M>,
	selected: number,
	excluded: number,
	thresholdLabel: string | undefined,
) =>
	[
		thresholdLabel !== undefined &&
			Badge(h, { variant: "muted", size: "xs", mono: true, className: "tracking-normal" }).children(
				thresholdLabel,
			),
		selected > 0 &&
			Badge(h, { variant: "muted", size: "xs", mono: true, className: "tracking-normal" }).children(
				String(selected),
			),
		excluded > 0 &&
			Badge(h, { variant: "crit", size: "xs", mono: true, className: "tracking-normal" }).children(
				`−${excluded}`,
			),
	] as const

const PANEL_STYLE = styleText({
	"--collapsible-panel-height": "auto",
	"--collapsible-panel-width": "auto",
	"animation-name": "none",
})

/** Base UI's settled Collapsible panel, as the filter sections draw it. */
export const SectionPanel = <M>(h: Html.H<M>, id: string) =>
	h.div.attrs({
		class: collapsiblePanelStyles,
		"data-open": "",
		"data-slot": "collapsible-panel",
		id,
		style: PANEL_STYLE,
	})

/** The section's root and trigger attributes, shared with the range section. */
export const SectionRoot = <M>(h: Html.H<M>, isOpen: boolean) =>
	h.div.attrs({
		"data-open": isOpen ? "" : undefined,
		"data-closed": isOpen ? undefined : "",
		"data-slot": "collapsible",
	})

export const SectionTrigger = <M>(h: Html.H<M>, isOpen: boolean, panelId: string) =>
	h.button.attrs({
		"aria-controls": isOpen ? panelId : undefined,
		"aria-disabled": "false",
		"aria-expanded": `${isOpen}`,
		class: cn(
			"group flex w-full items-center justify-between gap-2 py-1.5 hover:text-foreground active:text-foreground text-muted-foreground",
			eyebrowVariants({ variant: "label" }),
		),
		"data-panel-open": isOpen ? "" : undefined,
		"data-slot": "collapsible-trigger",
		tabindex: "0",
		type: "button",
	})

/** The title and its info mark, the left of a section's trigger. */
export const SectionTitle = <M>(h: Html.H<M>, title: string, description: string | undefined) =>
	h.span
		.class("flex min-w-0 items-center gap-1.5")
		.children(
			h.span.class("truncate").children(title),
			description !== undefined && FilterDescriptionMark(h, title, description),
		)

export const SectionChevron = <M>(h: Html.H<M>, isOpen: boolean) =>
	Icon(h, "ChevronDownIcon", {
		className: cn(
			"size-3.5 shrink-0 text-foreground-faint transition-transform duration-200 ease-out group-hover:text-muted-foreground",
			isOpen && "rotate-180",
		),
	})

const SectionSearch = <M>(h: Html.H<M>, config: FilterSectionConfig<M>, search: string) =>
	SearchInput(h, {
		id: `filter-section-${config.title}-search`,
		size: "sm",
		className: "mb-1.5",
		placeholder: `Search ${Str.toLowerCase(config.title)}…`,
		value: search,
		onInput: (value) =>
			config.toSectionsMessage(
				FilterSectionsMessage.ChangedSearch({ key: config.title, search: value }),
			),
		onClear: config.toSectionsMessage(
			FilterSectionsMessage.ChangedSearch({ key: config.title, search: "" }),
		),
	})

/** One facet section: a collapsible list of checkbox rows, optionally searchable; `null` when empty. */
export const FilterSection = <M>(h: Html.H<M>, config: FilterSectionConfig<M>) => {
	const excluded = config.excluded ?? []
	if (config.options.length === 0 && excluded.length === 0 && config.selected.length === 0) return null
	const defaultOpen = config.defaultOpen ?? true
	const state = sectionOf(config.sections, config.title, defaultOpen)
	// A list that already shows every value has nothing to search; a typed term keeps the box.
	// Chosen values missing from `options` still get a row, so they count toward the overflow.
	const valueCount = new Set([
		...Arr.map(config.options, (option) => option.name),
		...config.selected,
		...excluded,
	]).size
	const isSearchable =
		(config.isSearchable ?? false) && (valueCount > (config.maxVisible ?? 5) || state.search !== "")
	const { visible, hasMore, overflowingMatches } = visibleFilterOptions({
		options: config.options,
		selected: config.selected,
		excluded,
		search: isSearchable ? state.search : "",
		isShowingAll: state.isShowingAll,
		maxVisible: config.maxVisible ?? 5,
		...Option.match(Option.fromUndefinedOr(config.getOptionLabel), {
			onNone: () => undefined,
			onSome: (getOptionLabel) => ({ labelOf: getOptionLabel }),
		}),
	})
	const panelId = `filter-section-${config.title}-panel`
	const toSections = config.toSectionsMessage
	return SectionRoot(h, state.isOpen).children(
		SectionTrigger(h, state.isOpen, panelId)
			.on("click", toSections(FilterSectionsMessage.ToggledSection({ key: config.title, defaultOpen })))
			.children(
				SectionTitle(h, config.title, config.description),
				h.span
					.class("flex items-center gap-1.5")
					.children(
						...(state.isOpen
							? []
							: CollapsedBadges(
									h,
									config.selected.length,
									excluded.length,
									config.threshold?.collapsedLabel,
								)),
						SectionChevron(h, state.isOpen),
					),
			),
		state.isOpen &&
			SectionPanel(h, panelId).children(
				h.div.class("pb-2").children(
					isSearchable && SectionSearch(h, config, state.search),
					h.div.class("space-y-1.5").children(
						...(visible.length === 0
							? [
									h.div
										.attrs({
											class: cn(emptyMessageStyles, "py-2"),
											"data-slot": "empty-message",
										})
										.children("No matches"),
								]
							: Arr.map(visible, (option) => OptionRow(h, config, option))),
						overflowingMatches > 0 &&
							h.p
								.class("text-xs text-muted-foreground py-1")
								.children(
									`${countLabel(overflowingMatches, "more match", "more matches")}, keep typing to narrow`,
								),
						hasMore > 0 &&
							Button(
								h,
								{
									variant: "link",
									size: "xs",
									className:
										"h-5 px-0 text-muted-foreground hover:text-foreground active:text-foreground sm:h-5",
								},
								[state.isShowingAll ? "Show less" : `Show ${hasMore} more`],
							).on(
								"click",
								toSections(FilterSectionsMessage.ClickedShowMore({ key: config.title })),
							),
					),
				),
			),
	)
}

/** One checkbox with its label (and count). */
export const SingleCheckboxFilter = <M>(
	h: Html.H<M>,
	config: Readonly<{ title: string; isChecked: boolean; onToggle: M; count?: number | undefined }>,
) => {
	// No spaces: `aria-labelledby` reads a space as the gap between two ids, and neither exists.
	const inputId = `filter-${Str.replaceAll(/\s+/g, "-")(config.title)}`
	return h.div.class("flex items-center gap-2 py-1.5").children(
		...Checkbox(h, {
			id: `${inputId}-checkbox`,
			inputId,
			isChecked: config.isChecked,
			onToggle: config.onToggle,
		}),
		Label(h, {
			className:
				"flex-1 min-w-0 flex items-center gap-1.5 cursor-pointer text-xs text-foreground font-normal sm:text-xs",
		})
			.attrs({ for: inputId, id: labelId(inputId), title: config.title })
			.children(h.span.class("truncate").children(config.title)),
		config.count !== undefined &&
			h.span.class("text-xs text-muted-foreground tabular-nums").children(formatNumber(config.count)),
	)
}

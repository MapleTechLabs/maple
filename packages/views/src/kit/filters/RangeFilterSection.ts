// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, String as Str } from "effect"
import {
	filterChipCountStyles,
	filterChipPressedBorderStyles,
	filterChipVariants,
} from "../../ui/filter-chip.styles"
import type { RangePreset } from "../../ui/filters/range-distribution"
import { formatRange, type RangeUnit, UNIT_SUFFIX, UNIT_WORDS } from "../../ui/filters/range-format"
import { Button } from "../Button"
import { Badge } from "../Display"
import { Icon } from "../Icon"
import { Input } from "../Input"
import { TogglePrimitive } from "../Toggle"
import { SectionChevron, SectionPanel, SectionRoot, SectionTitle, SectionTrigger } from "./FilterSection"
import { FilterSectionsMessage, type FilterSectionsModel, sectionOf } from "./FilterSections"
import { RangeHistogram, type RangeBucket, type RangeHistogramEvent } from "./RangeHistogram"

// A collapsible min/max range filter with presets (Effect UI), as
// the Foldkit range filter section. The draft text lives in the caller's Model; it commits
// on blur, Enter or the caller's debounce.

export type { RangePreset } from "../../ui/filters/range-distribution"

export type RangeFilterSectionConfig<M> = Readonly<{
	title: string
	/** Meaning the label can't carry: the info mark beside the title, this text in its tooltip. */
	description?: string | undefined
	unit: RangeUnit
	/** The distribution above the inputs (drawn when it has more than one bucket). */
	histogram?: ReadonlyArray<RangeBucket> | undefined
	histogramUnitLabel?: string | undefined
	/** The bar under the pointer (the readout names it), and the histogram's pointer events. */
	histogramHover?: number | undefined
	/** The bar a held press went down on, for the drag preview. */
	histogramDrag?: number | undefined
	onHistogram?: ((event: RangeHistogramEvent) => M) | undefined
	minValue: number | undefined
	maxValue: number | undefined
	draft: Readonly<{ min: string; max: string }>
	presets: ReadonlyArray<RangePreset>
	/** Base UI `useId`s for the panel and the two inputs. */
	ids: Readonly<{ panel: string; min: string; max: string }>
	sections: FilterSectionsModel
	toSectionsMessage: (message: FilterSectionsMessage) => M
	onDraftChange: (min: string, max: string) => M
	onCommitDraft: M
	/** A preset, the clear button or the badge's ×: applied at once. */
	onApply: (min: number | undefined, max: number | undefined) => M
}>

const BoundInput = <M>(h: Html.H<M>, config: RangeFilterSectionConfig<M>, side: "min" | "max") =>
	Input(h, { id: config.ids[side], size: "sm", className: "text-base sm:text-xs" })
		.attrs({
			"aria-label": `${side === "min" ? "Minimum" : "Maximum"} ${Str.toLowerCase(config.title)} (${UNIT_WORDS[config.unit]})`,
			inputmode: "decimal",
			placeholder: side === "min" ? "0" : "max",
		})
		.value(config.draft[side])
		.on("input", ({ value }) =>
			side === "min"
				? config.onDraftChange(value, config.draft.max)
				: config.onDraftChange(config.draft.min, value),
		)
		.on("blur", config.onCommitDraft)
		.on("keydown", ({ key }) => (key === "Enter" ? config.onCommitDraft : undefined), {
			preventDefault: true,
		})

/** The filter chip a preset is drawn as (the `xs` on/off chip with its trailing value). */
const PresetChip = <M>(
	h: Html.H<M>,
	isPressed: boolean,
	onClick: M,
	label: string,
	count: string | undefined,
) =>
	TogglePrimitive(
		h,
		{
			isPressed,
			onClick,
			className: cn(filterChipVariants({ size: "xs" }), filterChipPressedBorderStyles.neutral),
			slot: "filter-chip",
		},
		[label, count !== undefined && h.span.class(filterChipCountStyles).children(count)],
	)

/** The active preset clicked again clears the range. */
const presetMessage = <M>(config: RangeFilterSectionConfig<M>, preset: RangePreset): M =>
	config.minValue === preset.min && config.maxValue === preset.max
		? config.onApply(undefined, undefined)
		: config.onApply(preset.min, preset.max)

const PanelBody = <M>(h: Html.H<M>, config: RangeFilterSectionConfig<M>) => {
	const hasActiveRange = config.minValue !== undefined || config.maxValue !== undefined
	const hasUnitText = /[a-z$]/i.test(config.draft.min) || /[a-z$]/i.test(config.draft.max)
	const { onHistogram } = config
	return h.div.class("space-y-1.5").children(
		config.histogram !== undefined &&
			config.histogram.length > 1 &&
			onHistogram !== undefined &&
			RangeHistogram(h, {
				buckets: config.histogram,
				unit: config.unit,
				unitLabel: config.histogramUnitLabel ?? "sessions",
				title: config.title,
				minValue: config.minValue,
				maxValue: config.maxValue,
				hoveredIndex: config.histogramHover,
				dragStart: config.histogramDrag,
				toMessage: onHistogram,
			}),
		h.div
			.class("flex items-center gap-1.5")
			.children(
				BoundInput(h, config, "min"),
				h.span.class("text-xs text-muted-foreground").children("–"),
				BoundInput(h, config, "max"),
				h.span
					.class("w-5 shrink-0 text-xs text-muted-foreground")
					.children(hasUnitText ? [] : [UNIT_SUFFIX[config.unit]]),
			),
		(config.presets.length > 0 || hasActiveRange) &&
			h.div.class("flex flex-wrap items-center gap-1").children(
				...Arr.map(config.presets, (preset) =>
					PresetChip(
						h,
						config.minValue === preset.min && config.maxValue === preset.max,
						presetMessage(config, preset),
						preset.label,
						preset.value === "" ? undefined : preset.value,
					),
				),
				hasActiveRange &&
					Button(
						h,
						{
							variant: "link",
							size: "xs",
							className:
								"ml-auto text-muted-foreground hover:text-foreground active:text-foreground",
						},
						["Clear"],
					).on("click", config.onApply(undefined, undefined)),
			),
	)
}

const Trigger = <M>(h: Html.H<M>, config: RangeFilterSectionConfig<M>, isOpen: boolean) => {
	const hasActiveRange = config.minValue !== undefined || config.maxValue !== undefined
	return SectionTrigger(h, isOpen, config.ids.panel)
		.on(
			"click",
			config.toSectionsMessage(
				FilterSectionsMessage.ToggledSection({ key: config.title, defaultOpen: true }),
			),
		)
		.children(
			SectionTitle(h, config.title, config.description),
			h.span.class("flex items-center gap-1.5").children(
				!isOpen &&
					hasActiveRange &&
					Badge(h, {
						variant: "muted",
						size: "xs",
						mono: true,
						className: "tracking-normal",
					}).children(
						formatRange(config.minValue, config.maxValue, config.unit),
						h.span
							.attrs({
								role: "button",
								tabindex: "0",
								"aria-label": `Clear ${Str.toLowerCase(config.title)} filter`,
								class: "rounded-xs hover:text-muted-foreground active:text-muted-foreground",
							})
							.on("click", config.onApply(undefined, undefined))
							// A `role="button"` answers Enter and Space as a native button does.
							.on(
								"keydown",
								({ key }) =>
									key === "Enter" || key === " "
										? config.onApply(undefined, undefined)
										: undefined,
								{ preventDefault: true },
							)
							.children(Icon(h, "XmarkIcon", { className: "size-3" })),
					),
				SectionChevron(h, isOpen),
			),
		)
}

/** A collapsible min/max range with shortcut presets. */
export const RangeFilterSection = <M>(h: Html.H<M>, config: RangeFilterSectionConfig<M>) => {
	const { isOpen } = sectionOf(config.sections, config.title, true)
	return SectionRoot(h, isOpen).children(
		Trigger(h, config, isOpen),
		isOpen &&
			SectionPanel(h, config.ids.panel).children(h.div.class("pb-2").children(PanelBody(h, config))),
	)
}

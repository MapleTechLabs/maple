// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { Array as Arr, String as Str } from "effect"
import { Badge } from "../Display"
import { FilterChip } from "../FilterChip"
import { HStack } from "../Stack"
import { styleText } from "../style-text"
import { SectionChevron, SectionPanel, SectionRoot, SectionTitle, SectionTrigger } from "./FilterSection"
import { FilterSectionsMessage, type FilterSectionsModel, sectionOf } from "./FilterSections"

// A collapsible pick-one filter (Effect UI): a row of chips where at most one is pressed, for a
// threshold such as a severity floor. The pressed chip clicked again clears the pick.

export type ChoiceFilterOption = Readonly<{
	value: string
	label: string
	/** The chip's accessible name when the label is an abbreviation (`WARN+`). */
	ariaLabel?: string | undefined
	/** A data colour drawn as a dot before the label. */
	color?: string | undefined
}>

export type ChoiceFilterSectionConfig<M> = Readonly<{
	title: string
	/** Meaning the label can't carry: the info mark beside the title, this text in its tooltip. */
	description?: string | undefined
	options: ReadonlyArray<ChoiceFilterOption>
	selected: string | undefined
	sections: FilterSectionsModel
	toSectionsMessage: (message: FilterSectionsMessage) => M
	/** A chip was clicked: the caller clears the pick when it is the selected one. */
	onPick: (value: string) => M
}>

const Dot = <M>(h: Html.H<M>, color: string) =>
	h.span.attrs({
		"aria-hidden": "true",
		class: "size-2 shrink-0 rounded-dot [corner-shape:squircle]",
		style: styleText({ "background-color": color }),
	})

/** A collapsible row of pick-one chips; collapsed, the trigger carries the pick as a badge. */
export const ChoiceFilterSection = <M>(h: Html.H<M>, config: ChoiceFilterSectionConfig<M>) => {
	const { isOpen } = sectionOf(config.sections, config.title, true)
	// `aria-controls` reads a space as a separator between ids, so a title of two words gets a dash.
	const panelId = `filter-section-${Str.replace(/\s+/g, "-")(config.title)}-panel`
	const picked = Arr.findFirst(config.options, (option) => option.value === config.selected)
	return SectionRoot(h, isOpen).children(
		SectionTrigger(h, isOpen, panelId)
			.on(
				"click",
				config.toSectionsMessage(
					FilterSectionsMessage.ToggledSection({ key: config.title, defaultOpen: true }),
				),
			)
			.children(
				SectionTitle(h, config.title, config.description),
				HStack(h, { gap: "1.5", as: "span" }).children(
					!isOpen &&
						Arr.map(Arr.fromOption(picked), (option) =>
							Badge(h, {
								variant: "muted",
								size: "xs",
								mono: true,
								className: "tracking-normal",
							}).children(option.label),
						),
					SectionChevron(h, isOpen),
				),
			),
		isOpen &&
			SectionPanel(h, panelId).children(
				HStack(h, { gap: "1", wrap: true, className: "pb-2" })
					.attrs({ role: "group", "aria-label": config.title })
					.children(
						Arr.map(config.options, (option) =>
							FilterChip(
								h,
								{
									isPressed: option.value === config.selected,
									onClick: config.onPick(option.value),
									size: "xs",
								},
								[option.color !== undefined && Dot(h, option.color), option.label],
							).attrs({ "aria-label": option.ariaLabel ?? option.label }),
						),
					),
			),
	)
}

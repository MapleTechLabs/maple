// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command, Component, UiSchema } from "@effect/ui"
import { readLocalStorage, writeLocalStorage } from "@maple/ui/lib/local-storage"
import { Effect, Option, Record as Rec, Schema } from "effect"
import { Model, type SectionState, sectionOf } from "../../ui/filters/filter-sections.helpers"

// The UI state of a filter rail's sections (Effect UI), as `../../ui/filters/filter-sections`
// keeps it: open or closed (remembered across pages), "Show N more" and the search text. A rail's
// sections share one remembered record, so the page's Model owns it and hands it to each section.

export { type SectionState, sectionOf } from "../../ui/filters/filter-sections.helpers"

/** `useSectionCollapse`'s storage: section key to open, shared by every sidebar. */
const STORAGE_KEY = "maple-filter-sections"
const Remembered = Schema.Record(Schema.String, Schema.Boolean)
const decodeRemembered = Schema.decodeUnknownOption(Schema.fromJsonString(Remembered))
const encodeRemembered = Schema.encodeSync(Schema.fromJsonString(Remembered))

export const FilterSectionsModel = Model
export type FilterSectionsModel = typeof FilterSectionsModel.Type

export { init as initFilterSections } from "../../ui/filters/filter-sections.helpers"

/** What a section's controls report; the page routes them to `updateFilterSections`. */
export const FilterSectionsMessage = UiSchema.TaggedEnum({
	ToggledSection: { key: Schema.String, defaultOpen: Schema.Boolean },
	ClickedShowMore: { key: Schema.String },
	ChangedSearch: { key: Schema.String, search: Schema.String },
})
export type FilterSectionsMessage = typeof FilterSectionsMessage.Type

const readRemembered = () =>
	Option.getOrElse(Option.flatMap(readLocalStorage(STORAGE_KEY), decodeRemembered), () => ({}))

/** Read before the rail renders its sections, on page entry; map its record to the page's message. */
export const ReadRememberedFilterSections = Command.make("ReadRememberedFilterSections", {}, () =>
	Effect.sync(readRemembered),
)

/** Remembers one section's open state for every page. */
export const SaveRememberedFilterSection = Command.make(
	"SaveRememberedFilterSection",
	{ args: { key: Schema.String, isOpen: Schema.Boolean } },
	({ key, isOpen }) =>
		Effect.sync(() => {
			writeLocalStorage(STORAGE_KEY, encodeRemembered({ ...readRemembered(), [key]: isOpen }))
			return Component.noop
		}),
)

/** The remembered record a read returned, kept as the sections' fallback. */
export const withRemembered = (
	model: FilterSectionsModel,
	remembered: Readonly<Record<string, boolean>>,
): FilterSectionsModel => ({ ...model, remembered })

const write = (model: FilterSectionsModel, key: string, next: SectionState): FilterSectionsModel => ({
	...model,
	sections: Rec.set(model.sections, key, next),
})

/** The next sections and the save a toggle needs: `$.evolve({ sections: next.model }).run(...next.commands)`. */
export const updateFilterSections = (
	model: FilterSectionsModel,
	message: FilterSectionsMessage,
): Readonly<{
	model: FilterSectionsModel
	commands: ReadonlyArray<ReturnType<typeof SaveRememberedFilterSection.make>>
}> =>
	FilterSectionsMessage.match(message, {
		ToggledSection: ({ key, defaultOpen }) => {
			const current = sectionOf(model, key, defaultOpen)
			const isOpen = !current.isOpen
			// Closing resets what it hid.
			const next = isOpen ? { ...current, isOpen } : { isOpen, isShowingAll: false, search: "" }
			return {
				model: { ...write(model, key, next), remembered: { ...model.remembered, [key]: isOpen } },
				commands: [SaveRememberedFilterSection.make({ key, isOpen })],
			}
		},
		ClickedShowMore: ({ key }) => {
			const current = sectionOf(model, key)
			return {
				model: write(model, key, { ...current, isShowingAll: !current.isShowingAll }),
				commands: [],
			}
		},
		ChangedSearch: ({ key, search }) => ({
			model: write(model, key, { ...sectionOf(model, key), search, isShowingAll: false }),
			commands: [],
		}),
	})

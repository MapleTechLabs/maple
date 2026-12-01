import { type AttributeFilterEntry, toExactAttributeFilters } from "@maple/views/lib/where-clause-filters"
import { AppRoute, hrefOf } from "../../../route"
import { PageOutMessage, type PageReturn } from "../../contract"
import type { Search } from "./derive"
import type { Message } from "./message"
import type { Model } from "./model"

// The explorer's query may carry attribute filters with `undefined` keys; the URL param never does.
type SearchInput = Omit<Search, "attributeFilters" | "resourceAttributeFilters"> & {
	readonly attributeFilters?: ReadonlyArray<AttributeFilterEntry> | undefined
	readonly resourceAttributeFilters?: ReadonlyArray<AttributeFilterEntry> | undefined
}

/** The list's URL search, as a new history entry or (`isReplace`) in place. */
export const navigate = (
	model: Model,
	search: SearchInput,
	isReplace = false,
): PageReturn<Model, Message> => ({
	model,
	outMessage: PageOutMessage.RequestedNavigation({
		url: hrefOf(
			AppRoute.Logs({
				search: {
					...search,
					attributeFilters: toExactAttributeFilters(search.attributeFilters),
					resourceAttributeFilters: toExactAttributeFilters(search.resourceAttributeFilters),
				},
			}),
		),
		isReplace,
	}),
})

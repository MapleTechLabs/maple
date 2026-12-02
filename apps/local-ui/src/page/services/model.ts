import * as FilterSections from "@maple/views/ui/filters/filter-sections"
import { Schema } from "effect"
import { Catalog } from "../../native/pages/services/fetch"
import { KeyedSchema } from "@maple/views/data/keyed"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Copies } from "../kit/copies"
import { Draft } from "../traces/model"

// The service catalog, as Schemas.

export { Catalog, ServiceCatalogEntry } from "../../native/pages/services/fetch"

export const Model = Schema.TaggedStruct("ServicesPage", {
	/** The time window's anchor, snapped to the minute; none until the clock is read. */
	maybeAnchorMs: Schema.Option(Schema.Number),
	nowMs: Schema.Number,
	/** The env/ns-filtered catalog (the rows). */
	catalog: KeyedSchema(Catalog, LoadFailure),
	/** The unfiltered catalog (the facets); unused while no filter is set, as both keys are one. */
	unfiltered: KeyedSchema(Catalog, LoadFailure),
	/** When the rows last loaded, for the "New data" pill. */
	catalogUpdatedAtMs: Schema.Number,
	search: Draft,
	sections: FilterSections.Model,
	isRefreshing: Schema.Boolean,
	copies: Copies,
})
export type Model = typeof Model.Type

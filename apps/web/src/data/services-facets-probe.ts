import { Schema } from "effect"

/** The operation the pages key the facets slot under: `requestKey(org, SERVICES_FACETS, { data })`. */
export const SERVICES_FACETS = "getServicesFacets"

const FacetItem = Schema.Struct({ name: Schema.String, count: Schema.Number })

/** `ServicesFacetsResponse` (`@maple/web-data/warehouse/services`), as the cache checks it. */
export const ServicesFacetsResponse = Schema.Struct({
	data: Schema.Struct({
		environments: Schema.Array(FacetItem),
		namespaces: Schema.Array(FacetItem),
		commitShas: Schema.Array(FacetItem),
		services: Schema.Array(FacetItem),
	}),
})

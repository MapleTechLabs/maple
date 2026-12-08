import { Schema } from "effect"

/** Selects need a real value for "no filter"; it never reaches the URL. */
export const ALL = "__all__"

/** One value a facet select offers, with how many calls carry it. */
export type FacetOption = Readonly<{ name: string; count: number }>

/** The URL value a facet select's change writes. */
export const facetValue = (value: string): string | undefined => (value === ALL ? undefined : value)

/** The URL params the facet selects write. */
export const FacetKey = Schema.Literals(["service", "model", "env"])
export type FacetKey = typeof FacetKey.Type

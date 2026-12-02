// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The provider's lookups per source, the metric list's services and the board's variable names, for the
// query panels' where editors.
import * as AsyncData from "@maple/views/data/async-data"
import { Array as Arr, Record as Rec } from "effect"
import type { QueryDraft } from "../../../../page/kit/query-builder/draft"
import type { WhereClauseAutocompleteValues } from "../../../../page/kit/query-builder/where-clause-autocomplete"
import {
	type AutocompleteSlots,
	autocompleteField,
	lookupTraceFacets,
	metricKeysOf,
	type WhereValueSources,
	whereValuesOf,
} from "../../../../page/kit/query-builder/where-values"
import type { EditorView } from "./editor"

/** The answered lookups as the slots the shared `whereValuesOf` reads. */
const slotsOf = (v: EditorView): AutocompleteSlots =>
	Rec.map(v.slots ?? {}, (names, lookup) => ({ key: lookup, data: AsyncData.Success({ data: names }) }))

const sourcesOf = (v: EditorView, query: QueryDraft | undefined): WhereValueSources => {
	const slots = slotsOf(v)
	return {
		slots,
		traceFacets: () => lookupTraceFacets(slots),
		// A picked metric suggests only its own keys, none until they arrive.
		metricAttributeKeys: () =>
			query?.dataSource === "metrics" && query.metricName !== ""
				? (metricKeysOf(v.metricKeys, query)?.attributes ?? [])
				: autocompleteField(slots, "metricAttributeKeys", "keys"),
		metricServices: v.metricServices,
	}
}

/** The provider's values for a source the list widget reads (no variables). */
export const providerValuesOf = (
	v: EditorView,
	dataSource: "traces" | "logs" | "product_events",
): WhereClauseAutocompleteValues => whereValuesOf(dataSource, sourcesOf(v, undefined))

/** The source's values, with a picked metric's own keys and the board's variable names. */
export const baseValuesOf = (v: EditorView, query: QueryDraft): WhereClauseAutocompleteValues => ({
	...whereValuesOf(query.dataSource, sourcesOf(v, query)),
	variables: Arr.map(v.model.variables, (variable) => variable.name),
})

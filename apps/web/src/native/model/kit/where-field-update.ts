import type { QueryBuilderDataSource } from "@maple/query-model"
import {
	type WhereClauseAutocompleteScope,
	type WhereClauseAutocompleteValues,
} from "./query-builder/where-clause-autocomplete"
import { type WhereValuesRequest } from "./where-field-command"

// Where-clause autocomplete for any number of fields: the caret, the open list, the active key's
// values, and an applied suggestion handed back to the owner as the field's new text.

export type ActiveKeyKind = "attr" | "resource"

/** What the owner knows about one field: its text, vocabulary and where its key values come from. */
export type WhereFieldSpec = Readonly<{
	expression: string
	textareaId: string
	dataSource: QueryBuilderDataSource
	scope?: WhereClauseAutocompleteScope
	/** The editor's `values`; the active key's own values are merged in when they are read. */
	values: WhereClauseAutocompleteValues
	/** The read for the key the caret is in, or null where none is needed. */
	requestOf: (kind: ActiveKeyKind, attributeKey: string) => WhereValuesRequest | null
}>

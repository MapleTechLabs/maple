import { Schema } from "effect"

/** Each set of later pages belongs to one generation of the initial logs query. */
export const laterPagesFields = <P extends Schema.Top>(page: P) => ({
	/** Bumped by every fresh set of pages: a page fetched for an earlier one is dropped. */
	generation: Schema.Number,
	pages: Schema.Array(page),
	isFetching: Schema.Boolean,
	/** The last page request failed: the list asks again only on a retry, and its footer says so. */
	isFailed: Schema.Boolean,
	/** The last page signaled the end of the list. */
	isStopped: Schema.Boolean,
})

import * as LogsExplorer from "@maple/views/logs/explorer"
import { Schema } from "effect"
import { Copies } from "../kit/copies"

// The Logs page: the shared logs explorer in Local's page shell, its window anchored on the clock.

export const Model = Schema.TaggedStruct("LogsPage", {
	/** The time window's anchor, snapped to the minute; none until the clock is read. */
	maybeAnchorMs: Schema.Option(Schema.Number),
	explorer: LogsExplorer.Model,
	/** The hash's filters last loaded: a Back that changes the search puts it back in the box. */
	query: LogsExplorer.LogsQuery,
	/** Refresh spins until the main read it started settles. */
	isRefreshing: Schema.Boolean,
	copies: Copies,
})
export type Model = typeof Model.Type

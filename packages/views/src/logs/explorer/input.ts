// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * What every explorer piece reads from its host (the URL's query, the resolved window, the pin,
 * the zone and the scope), and the args of each read: a host that declares one of these queries
 * itself (to know the list is empty, or failed) builds the same args and shares the entry.
 */
import { computeBucketSeconds } from "@maple/web-data/warehouse/timeseries-utils"
import { Schema } from "effect"
import { HISTOGRAM_TARGET_POINTS } from "./derive"
import { LogsWindow } from "./model"
import { facetFiltersOf, listFiltersOf, LogsQuery, modeOf, volumeFiltersOf } from "./query"

export const ExplorerInput = Schema.Struct({
	/** Scopes every read: the org, or Maple Local's single tenant. */
	scope: Schema.String,
	query: LogsQuery,
	/** `null` until the host resolves the window: nothing is requested before. */
	window: Schema.NullOr(LogsWindow),
	/** The app-wide namespace pin, applied to every read; `null` in an app without one. */
	pinnedNamespace: Schema.NullOr(Schema.String),
	timeZone: Schema.String,
})
export type ExplorerInput = typeof ExplorerInput.Type

/** The stream's list (the first page; later pages join the same entry). */
export const listArgs = (input: ExplorerInput) =>
	input.window === null
		? undefined
		: { scope: input.scope, ...input.window, filters: listFiltersOf(input.query, input.pinnedNamespace) }

export const facetsArgs = (input: ExplorerInput) =>
	input.window === null
		? undefined
		: { scope: input.scope, ...input.window, filters: facetFiltersOf(input.query, input.pinnedNamespace) }

export const volumeArgs = (input: ExplorerInput) =>
	input.window === null
		? undefined
		: {
				scope: input.scope,
				...input.window,
				filters: volumeFiltersOf(input.query, input.pinnedNamespace),
				bucketSeconds: computeBucketSeconds(
					input.window.startTime,
					input.window.endTime,
					HISTOGRAM_TARGET_POINTS,
				),
			}

export const attributeKeysArgs = (input: ExplorerInput) =>
	input.window === null ? undefined : { scope: input.scope, ...input.window }

/** The patterns read, the same filters as the list. */
export const patternsArgs = listArgs

/** Whether the query asks for patterns; it shows them only when the source mines them too. */
export const asksForPatterns = (input: ExplorerInput): boolean => modeOf(input.query) === "patterns"

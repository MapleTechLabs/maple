import { Effect, Schema } from "effect"
import { Command, Mount } from "foldkit"
import { settleTo } from "../../data/load-failure"
import { SEARCH_DEBOUNCE } from "../../data/timing"
import { Density, readLogsViewPreferences, saveLogsViewPreferences } from "../../ui/logs/viewer"
import {
	LogFiltersRequest,
	LogSource,
	LogsSearchRequest,
	LogVolumeRequest,
	LogWindowRequest,
} from "../log-source"
import { Message } from "./message"

// Every read goes through `LogSource`, so the same explorer runs on the API and on chDB. Fetches
// carry their request key back so `update` drops a superseded answer, and are interruptible by it
// so a host on a one-query-at-a-time store can stop a read nothing waits for.

/** Whether the source mines patterns: the toolbar's Patterns mode follows the source, not a flag. */
export const ReadSource = Command.define("ReadLogsExplorerSource", {
	messages: [Message.CompletedReadSource],
	execute: LogSource.use((source) =>
		Effect.succeed(Message.CompletedReadSource({ hasPatterns: source.logPatterns !== undefined })),
	),
})

export const FetchFirstPage = Command.define("FetchLogsFirstPage", {
	args: { key: Schema.String, request: LogsSearchRequest },
	messages: [Message.CompletedFetchFirstPage],
	interrupt: { keyFields: ["key"], toKey: ({ key }) => key },
	execute: ({ key, request }) =>
		LogSource.use((source) => source.searchLogs(request)).pipe(
			settleTo((result) => Message.CompletedFetchFirstPage({ key, result })),
		),
})

/** The page after `request.cursor`, for the first page it was started under. */
export const FetchNextPage = Command.define("FetchLogsNextPage", {
	args: { key: Schema.String, generation: Schema.Number, request: LogsSearchRequest },
	messages: [Message.CompletedFetchNextPage],
	interrupt: { keyFields: ["key", "generation"], toKey: ({ key, generation }) => `${key}#${generation}` },
	execute: ({ key, generation, request }) =>
		LogSource.use((source) => source.searchLogs(request)).pipe(
			settleTo((result) => Message.CompletedFetchNextPage({ key, generation, result })),
		),
})

export const FetchFacets = Command.define("FetchLogsFacets", {
	args: { key: Schema.String, request: LogFiltersRequest },
	messages: [Message.CompletedFetchFacets],
	interrupt: { keyFields: ["key"], toKey: ({ key }) => key },
	execute: ({ key, request }) =>
		LogSource.use((source) => source.logFacets(request)).pipe(
			settleTo((result) => Message.CompletedFetchFacets({ key, result })),
		),
})

export const FetchVolume = Command.define("FetchLogsVolume", {
	args: { key: Schema.String, request: LogVolumeRequest },
	messages: [Message.CompletedFetchVolume],
	interrupt: { keyFields: ["key"], toKey: ({ key }) => key },
	execute: ({ key, request }) =>
		LogSource.use((source) => source.logVolume(request)).pipe(
			settleTo((result) => Message.CompletedFetchVolume({ key, result })),
		),
})

/** What the Columns picker offers. */
export const FetchAttributeKeys = Command.define("FetchLogAttributeKeys", {
	args: { key: Schema.String, request: LogWindowRequest },
	messages: [Message.CompletedFetchAttributeKeys],
	interrupt: { keyFields: ["key"], toKey: ({ key }) => key },
	execute: ({ key, request }) =>
		LogSource.use((source) => source.logAttributeKeys(request)).pipe(
			settleTo((result) => Message.CompletedFetchAttributeKeys({ key, result })),
		),
})

/** Only sent once `ReadSource` found `logPatterns`. */
export const FetchPatterns = Command.define("FetchLogPatterns", {
	args: { key: Schema.String, request: LogFiltersRequest },
	messages: [Message.CompletedFetchPatterns],
	interrupt: { keyFields: ["key"], toKey: ({ key }) => key },
	execute: ({ key, request }) =>
		LogSource.use((source) =>
			source.logPatterns === undefined
				? Effect.succeed({ patterns: [], totalSampled: 0, isTruncated: false })
				: source.logPatterns(request),
		).pipe(settleTo((result) => Message.CompletedFetchPatterns({ key, result }))),
})

/** The view preferences and the number locale, read on entry. */
export const ReadPreferences = Command.define("ReadLogsPreferences", {
	messages: [Message.CompletedReadPreferences],
	execute: Effect.map(readLogsViewPreferences, (preferences) =>
		Message.CompletedReadPreferences({ ...preferences, locale: navigator.language }),
	),
})

export const SavePreferences = Command.define("SaveLogsPreferences", {
	args: { wrap: Schema.Boolean, density: Density },
	messages: [Message.CompletedSavePreference],
	execute: (preferences) =>
		Effect.as(saveLogsViewPreferences(preferences), Message.CompletedSavePreference()),
})

export const WaitSearchDebounce = Command.define("WaitLogsSearchDebounce", {
	args: { generation: Schema.Number },
	messages: [Message.ElapsedSearchDebounce],
	execute: ({ generation }) =>
		Effect.as(Effect.sleep(SEARCH_DEBOUNCE), Message.ElapsedSearchDebounce({ generation })),
})

/** The filter rail is in the DOM (its facets read as it renders, so no paint wait). */
export const MountFilterRail = Mount.define("MountLogsFilterRail", {
	messages: [Message.MountedFilterRail],
	execute: () => Effect.succeed(Message.MountedFilterRail()),
})

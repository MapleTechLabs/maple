// The logs explorer: one page body for the dashboard and Maple Local. It reads through
// `LogSource` (each app answers from its own backend), keeps its filters in a `LogsQuery` the
// host stores in its URL, and leaves the frame, the window and the empty state to the host. A
// feature only one app can back is an optional `LogSource` method (`logPatterns`), never a flag.
export * as Commands from "./explorer/command"
export { Message } from "./explorer/message"
export { LogsWindow, Model, OutMessage } from "./explorer/model"
export { followSearch, init, jumpToLatest, load, update, withSearchText } from "./explorer/update"
export type { InitOptions, Input, Return } from "./explorer/update"
export { isInspectingOf } from "./explorer/derive"
export {
	activeFilterCount,
	excludedValues,
	hasActiveFilters,
	LOGS_QUERY_KEYS,
	LogsMode,
	LogsQuery,
	logsQueryOf,
	modeOf,
	withoutExclusions,
	withoutFilters,
} from "./explorer/query"
export { hasRows, navigationKeys } from "./explorer/subscription"
export { chipsView, isEmpty, isPatternsShown, sheetView, streamView, toolbarView } from "./explorer/view"
export type { ChipsInputs, SheetInputs, StreamInputs } from "./explorer/view"
export { railView } from "./explorer/view-rail"
export type { RailInputs } from "./explorer/view-rail"
export { volumeView, LOGS_VOLUME_CHART_HEIGHT } from "./explorer/view-volume"
export type { VolumeInputs } from "./explorer/view-volume"

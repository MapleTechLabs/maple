// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Html } from "effect/ui/html"
import { LogsStream, type LogsStreamProps } from "@maple/views/kit/logs/LogsStream"
import { logTimeFormat, toLogRowView, type LogRowLinks } from "@maple/views/kit/logs/log-row-view"
import { COMPACT_ROW_HEIGHT } from "@maple/views/kit/logs/log-row.helpers"
import { Array as Arr, Option, Schema } from "effect"
import { makeIsland } from "../../effect-island/island"
import { LOGS_STREAM_ROWS } from "./live-logs-stream-data"

/**
 * The /logs stream itself (the dashboard's `LogsStream`) over example rows: a click expands a row,
 * chips open their attribute card. Times read in UTC so the server and the browser render the same
 * text. The landing has no detail sheet, so opening a row expands it.
 */

const TIME_ZONE = "UTC"

/** The landing has no trace or log pages to link a row to. */
const NO_LINKS: LogRowLinks = { trace: () => "", log: Option.none() }

const rows = Arr.map(LOGS_STREAM_ROWS, (log) => toLogRowView(log, [], logTimeFormat(TIME_ZONE), NO_LINKS))

const Props = Schema.Struct({})

/** The stream as the landing shows it. */
export const LANDING_STREAM_PROPS: LogsStreamProps = {
	id: "landing-logs",
	rows,
	wrap: false,
	density: "compact",
	pinnedColumns: [],
	timeZone: TIME_ZONE,
	isWaiting: false,
	footerText: `${rows.length} logs`,
	canFilter: false,
	// The browser measures the rows when it mounts; the server lays this short stream out whole.
	initialRowHeight: COMPACT_ROW_HEIGHT,
	isOpenExpanding: true,
}

const LiveLogsStreamRoot = Html.component({
	name: "LiveLogsStream",
	props: Props,
	model: Schema.Struct({}),
	message: Schema.Never,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) => LogsStream(h, { props: LANDING_STREAM_PROPS }),
})

export const LiveLogsStream = makeIsland({ component: LiveLogsStreamRoot, Props })

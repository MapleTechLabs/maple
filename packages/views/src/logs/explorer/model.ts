import { Schema } from "effect"
import { defineMessageUnion } from "foldkit/message"
import * as Chart from "../../charts/chart"
import { ChartEnvFields } from "../../charts/chart-env"
import { laterPagesFields } from "../../data/infinite-pages"
import { KeyedSchema } from "../../data/keyed"
import { LoadFailure } from "../../data/load-failure"
import * as FilterSections from "../../ui/filters/filter-sections"
import { LogRecord } from "../../ui/logs/log-row-view"
import * as LogsStream from "../../ui/logs/logs-stream"
import { Density } from "../../ui/logs/viewer"
import * as Popover from "../../ui/popover"
import * as ToggleGroup from "../../ui/toggle-group"
import * as Tooltip from "../../ui/tooltip"
import * as LogDetail from "../log-sheet"
import { LogAttributeKey, LogFacets, LogPatterns, LogsSearchPage, LogVolumeBucket } from "../log-source"
import { LogsQuery } from "./query"

/** Later pages: owned by one first page (`generation`), reset with it. */
export const Pagination = Schema.Struct(laterPagesFields(LogsSearchPage))
export type Pagination = typeof Pagination.Type

export const VolumeBrush = Schema.Struct({
	left: Schema.NullOr(Schema.String),
	right: Schema.NullOr(Schema.String),
	isSelecting: Schema.Boolean,
})
export type VolumeBrush = typeof VolumeBrush.Type

export const LogsWindow = Schema.Struct({ startTime: Schema.String, endTime: Schema.String })
export type LogsWindow = typeof LogsWindow.Type

export const Model = Schema.Struct({
	id: Schema.String,
	/** The app's path for one log's page; without it, the sheet has no full-page link. */
	logPagePath: Schema.NullOr(Schema.String),
	/** The source answers `logPatterns`, so the toolbar offers the Patterns mode. */
	hasPatterns: Schema.Boolean,
	/** `hasPatterns` is known: a patterns URL waits for it rather than reading the list first. */
	isSourceRead: Schema.Boolean,
	/** The window the reads were last requested for; `null` until the host resolves one. */
	window: Schema.NullOr(LogsWindow),
	/** The first page; later pages are `pagination`. */
	firstPage: KeyedSchema(LogsSearchPage, LoadFailure),
	pagination: Pagination,
	facets: KeyedSchema(LogFacets, LoadFailure),
	/** The filter rail has mounted: until then its facets are not requested. */
	isFilterRailMounted: Schema.Boolean,
	volume: KeyedSchema(Schema.Array(LogVolumeBucket), LoadFailure),
	attributeKeys: KeyedSchema(Schema.Array(LogAttributeKey), LoadFailure),
	patterns: KeyedSchema(LogPatterns, LoadFailure),
	volumeChart: Chart.Model,
	volumeBrush: VolumeBrush,
	stream: LogsStream.Model,
	/** Stored as `maple.logs.wrap` / `maple.logs.density`, read on entry. */
	wrap: Schema.Boolean,
	density: Density,
	/** The search box text, ahead of its 300 ms debounce into the query. */
	searchText: Schema.String,
	searchGeneration: Schema.Number,
	locale: Schema.String,
	/** Holds the live tail while the reader inspects. */
	isInspecting: Schema.Boolean,
	isScrolledAway: Schema.Boolean,
	filterSections: FilterSections.Model,
	/** The toolbar's tooltips, one Tooltip shared by its triggers. */
	toolbarTooltip: Tooltip.Model,
	columnsPopover: Popover.Model,
	searchHelp: Popover.Model,
	modeToggle: ToggleGroup.Model,
	/** The log sheet; `selectedIndex` is its row, by index into the stream. */
	detail: LogDetail.Model,
	selectedIndex: Schema.NullOr(Schema.Number),
	...ChartEnvFields,
})
export type Model = typeof Model.Type

/** What the explorer asks of its host: it never touches the URL, the clock or a toast itself. */
export const OutMessage = /* @__PURE__ */ defineMessageUnion({
	/** A filter, column or mode changed: the host writes `query` into its URL. */
	ChangedQuery: { query: LogsQuery, isReplace: Schema.Boolean },
	/** A drag across the volume strip: the host makes it the window. */
	ChoseTimeRange: { startTime: Schema.String, endTime: Schema.String },
	Copied: { label: Schema.UndefinedOr(Schema.String), isOk: Schema.Boolean },
	/** The rail's pinned-namespace notice: the host lifts the app-wide pin. */
	ClickedClearNamespacePin: {},
	/** A log opened in the sheet (a row, or a step to another log). */
	OpenedLog: { log: LogRecord },
})
export type OutMessage = typeof OutMessage.Type

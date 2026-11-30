import { Schema } from "effect"
import { KeyedSchema } from "@maple/views/data/keyed"
import { LoadFailure } from "@maple/views/data/load-failure"
import { TimeWindow } from "../../../data/time-range"
import { ReplaysSearch } from "../../../route/search"
import * as FilterSections from "@maple/views/ui/filters/filter-sections"
import { SignalPresenceData } from "@maple/views/data/signal-presence"
import * as TimeRangePicker from "../../kit/time-range-picker"
import { SessionRow } from "../kit/session-row"
import { VirtualWindow } from "../kit/virtualize"
import { laterPagesFields } from "@maple/views/data/infinite-pages"

// The `/replays` list.

export type Search = typeof ReplaysSearch.Type

/** One `listReplays` page. */
export const ReplaysPage = Schema.Struct({
	rows: Schema.Array(SessionRow),
	hasMore: Schema.Boolean,
	nextCursor: Schema.NullOr(Schema.String),
})
export type ReplaysPage = typeof ReplaysPage.Type

const FacetItem = Schema.Struct({ name: Schema.String, count: Schema.Number })

/** `getReplaysFacets`: option counts, header totals and the session-length distribution. */
export const ReplaysFacets = Schema.Struct({
	services: Schema.Array(FacetItem),
	browsers: Schema.Array(FacetItem),
	countries: Schema.Array(FacetItem),
	devices: Schema.Array(FacetItem),
	groups: Schema.Array(FacetItem),
	pages: Schema.Array(FacetItem),
	tags: Schema.Array(FacetItem),
	errorCount: Schema.Number,
	totalSessions: Schema.Number,
	liveSessions: Schema.Number,
	durationBuckets: Schema.Array(FacetItem),
	durationP50: Schema.Number,
	durationP95: Schema.Number,
})
export type ReplaysFacets = typeof ReplaysFacets.Type

/** The pages after the first, for the current first-page key. */
export const Pagination = Schema.Struct({
	key: Schema.NullOr(Schema.String),
	/** `generation` is also bumped by a Reload. */
	...laterPagesFields(ReplaysPage),
})
export type Pagination = typeof Pagination.Type

const Draft = Schema.Struct({ min: Schema.String, max: Schema.String })

export const Model = Schema.Struct({
	search: ReplaysSearch,
	window: Schema.NullOr(TimeWindow),
	/** The time zone `window` was resolved in: a new zone re-resolves it. */
	windowZone: Schema.NullOr(Schema.String),
	nowMs: Schema.Number,
	firstPage: KeyedSchema(ReplaysPage, LoadFailure),
	pagination: Pagination,
	facets: KeyedSchema(ReplaysFacets, LoadFailure),
	/** Folded low-signal runs the reader opened, by their first session id. */
	expandedRuns: Schema.Array(Schema.String),
	/** The virtualizer's window over the rows, as the list Mount reports it. */
	virtualWindow: VirtualWindow,
	presence: SignalPresenceData.schema,
	/** The toolbar search: what is typed, and the debounce run that may still commit it. */
	query: Schema.String,
	queryGeneration: Schema.Number,
	/** The sidebar's identity inputs; each commits on Enter. */
	userText: Schema.String,
	userIdText: Schema.String,
	durationDraft: Draft,
	activeDraft: Draft,
	/** The hovered histogram bar per range, for its readout. */
	histogramHover: Schema.Record(Schema.String, Schema.Number),
	draftVersion: Schema.Number,
	filterSections: FilterSections.Model,
	timePicker: TimeRangePicker.Model,
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
})
export type Model = typeof Model.Type

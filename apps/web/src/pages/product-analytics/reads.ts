// The reads `/product-analytics` makes for a search and a window: the rail's options always, then
// the tab's own. A read left `undefined` is off (its panel is not on this tab, or has nothing to ask).
import * as Num from "effect/Number"
import { previousWindow } from "../analytics/model/previous-window"
import type { TimeWindow } from "../../data/time-range"
import type {
	AttributeKeysArgs,
	BreakdownsArgs,
	EventNamesArgs,
	FunnelArgs,
	PagesArgs,
	PathsArgs,
} from "../../queries/product-analytics"
import {
	funnelBreakdownParamsOf,
	funnelCountsParamsOf,
	funnelParamsOf,
	pathsParamsOf,
	populationOf,
	type Search,
	tabOf,
} from "./definition"

export const EVENTS_LIMIT = 200
const BREAKDOWN_LIMIT = 50
/** Pages a page step's input offers. */
const PAGES_LIMIT = 100
/** Property keys the breakdown picker offers. */
const ATTRIBUTE_KEYS_LIMIT = 200

export type Reads = Readonly<{
	breakdowns: BreakdownsArgs
	events: EventNamesArgs
	previousEvents?: EventNamesArgs | undefined
	funnel?: FunnelArgs | undefined
	previousFunnel?: FunnelArgs | undefined
	funnelBreakdown?: FunnelArgs | undefined
	attributeKeys?: AttributeKeysArgs | undefined
	userPropertyKeys?: AttributeKeysArgs | undefined
	groupPropertyKeys?: AttributeKeysArgs | undefined
	pages?: PagesArgs | undefined
	paths?: PathsArgs | undefined
}>

export const readsOf = (search: Search, window: TimeWindow, orgId: string): Reads => {
	const population = populationOf(search)
	const { startTime, endTime } = window
	const previous = previousWindow(startTime, endTime)
	// One past the limit, so a full answer can tell "exactly 200" from "more than 200".
	const events = (range: TimeWindow): EventNamesArgs => ({
		orgId,
		...range,
		limit: Num.increment(EVENTS_LIMIT),
		...population,
	})
	const rail: Reads = {
		breakdowns: { orgId, startTime, endTime, limitPerDimension: BREAKDOWN_LIMIT, ...population },
		events: events(window),
	}
	const pages: PagesArgs = { orgId, startTime, endTime, limit: PAGES_LIMIT }
	switch (tabOf(search)) {
		case "events":
			return { ...rail, previousEvents: events(previous) }
		case "funnels": {
			const funnel = (range: TimeWindow, params: ReturnType<typeof funnelParamsOf>) =>
				params === null ? undefined : { orgId, ...range, ...params }
			// The event properties' lookup names no scope; the user and account ones do.
			const eventKeys: AttributeKeysArgs = { orgId, startTime, endTime, limit: ATTRIBUTE_KEYS_LIMIT }
			return {
				...rail,
				pages,
				attributeKeys: eventKeys,
				userPropertyKeys: { ...eventKeys, scope: "user" },
				groupPropertyKeys: { ...eventKeys, scope: "group" },
				funnel: funnel(window, funnelParamsOf(search)),
				previousFunnel: funnel(previous, funnelCountsParamsOf(search)),
				funnelBreakdown: funnel(window, funnelBreakdownParamsOf(search)),
			}
		}
		case "paths": {
			const params = pathsParamsOf(search)
			return {
				...rail,
				pages,
				paths: params === null ? undefined : { orgId, startTime, endTime, ...params },
			}
		}
	}
}

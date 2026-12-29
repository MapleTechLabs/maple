import { Number as Num, Effect, Schema, Array as Arr, Record as Rec, String as Str, Option } from "effect"
import { ProductEventKind } from "@maple/mcp-outputs"
import { productEventNames } from "@maple/query-engine/observability"
import type { McpToolRegistrar } from "./types"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import { withTenantExecutor } from "../lib/query-warehouse"
import { CurrentMcpTenant } from "../tenant"
import { MCP_PRODUCT_EVENTS_MAX_HOURS } from "../lib/time"
import { formatNumber, truncate } from "../lib/format"
import { stringifyJson } from "../lib/json"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"

const TOOL = "list_product_events"
const WINDOW = P.timeWindow({ defaultHours: Num.multiply(7, 24), maxHours: MCP_PRODUCT_EVENTS_MAX_HOURS })

/** The query's own cap: a kind or name filter applies after it, so a narrowed read fetches all of it. */
const QUERY_MAX = 200

/** The keys a suggested funnel can count by, the default first, with how many of each an event has. */
const FUNNEL_KEYS = [
	["person", (event: EventReach) => event.persons],
	["group", (event: EventReach) => event.groups],
	["session", (event: EventReach) => event.sessions],
] as const
interface EventReach {
	readonly persons: number
	readonly groups: number
	readonly sessions: number
}

const TRACK_HINT =
	'To record product events call `maple.track("signup_completed", { plan: "pro" })` from the browser SDK, or `MapleEvents.track()` server-side; each name then shows up here and can be a funnel step.'

export function registerListProductEventsTool(server: McpToolRegistrar) {
	server.define({
		name: TOOL,
		title: "List Product Events",
		description:
			"List the product event names an org recorded (browser `track()` events, server-side events, page views) with how often each fired and how many sessions, persons and groups (accounts) it reached. Use it to find exact step names for `query_funnel`. `kind`: `custom` is a `track()` or server event, `navigation` a page view, `screen` a mobile screen. `kind` and `search` select among the 200 most frequent names in the window.",
		parameters: Schema.Struct({
			...WINDOW.fields,
			kind: P.optionalOneOf(
				ProductEventKind.literals,
				"Only events of this kind (see the description for what each means). Default: all.",
			),
			search: P.optionalText("Case-insensitive substring match on the event name."),
			host: P.optionalText("Only events from sessions on this site host."),
			page_path: P.optionalText("Only events from sessions that viewed this page path."),
			referrer_host: P.optionalText("Only events from sessions referred by this host."),
			country: P.optionalText("Only events from sessions in this country (ISO code)."),
			utm_source: P.optionalText("Only events from sessions carrying this utm_source."),
			utm_medium: P.optionalText("Only events from sessions carrying this utm_medium."),
			utm_campaign: P.optionalText("Only events from sessions carrying this utm_campaign."),
			limit: P.limit({ default: 50, max: QUERY_MAX, noun: "event names" }),
		}),
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Listing product events"],
		handler: Effect.fn("McpTool.listProductEvents")(function* (params) {
			const { st, et } = yield* WINDOW.resolve(params, TOOL)
			const limit = params.limit

			const tenant = yield* CurrentMcpTenant
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.ai.kind": params.kind ?? "any",
				"maple.ai.limit": limit,
			})

			// The query ranks every name; kind and name filters apply here so the limit still means
			// "names shown". Fetch the full cap when narrowing. One row past either says names were left out.
			const narrowed = params.kind !== undefined || params.search !== undefined
			const rows = yield* withTenantExecutor(
				productEventNames({
					startTime: st,
					endTime: et,
					limit: Num.increment(narrowed ? QUERY_MAX : limit),
					filters: {
						...Option.match(Option.fromUndefinedOr(params.host), {
							onNone: () => undefined,
							onSome: (host) => ({ host }),
						}),
						...Option.match(Option.fromUndefinedOr(params.page_path), {
							onNone: () => undefined,
							onSome: (page_path) => ({ pagePath: page_path }),
						}),
						...Option.match(Option.fromUndefinedOr(params.referrer_host), {
							onNone: () => undefined,
							onSome: (referrer_host) => ({ referrerHost: referrer_host }),
						}),
						...Option.match(Option.fromUndefinedOr(params.country), {
							onNone: () => undefined,
							onSome: (country) => ({ country }),
						}),
						...Option.match(Option.fromUndefinedOr(params.utm_source), {
							onNone: () => undefined,
							onSome: (utm_source) => ({ utmSource: utm_source }),
						}),
						...Option.match(Option.fromUndefinedOr(params.utm_medium), {
							onNone: () => undefined,
							onSome: (utm_medium) => ({ utmMedium: utm_medium }),
						}),
						...Option.match(Option.fromUndefinedOr(params.utm_campaign), {
							onNone: () => undefined,
							onSome: (utm_campaign) => ({ utmCampaign: utm_campaign }),
						}),
					},
				}),
			).pipe(Effect.catchTags(warehouseToMcpHandlers(TOOL)))

			const search = params.search?.toLowerCase()
			const matched = Arr.filter(
				Arr.filter(
					rows.slice(0, QUERY_MAX),
					(row) => params.kind === undefined || row.kind === params.kind,
				),
				(row) => search === undefined || Str.includes(search)(Str.toLowerCase(row.eventName)),
			)
			const events = Arr.map(matched.slice(0, limit), (row) => ({
				eventName: row.eventName,
				kind: row.kind,
				count: row.count,
				sessions: row.sessions,
				persons: row.persons,
				groups: row.groups,
			}))
			const filters = Rec.filter(
				{
					host: params.host,
					page_path: params.page_path,
					referrer_host: params.referrer_host,
					country: params.country,
					utm_source: params.utm_source,
					utm_medium: params.utm_medium,
					utm_campaign: params.utm_campaign,
				},
				(value): value is string => value !== undefined,
			)
			yield* Effect.annotateCurrentSpan("result.rowCount", events.length)

			return {
				timeRange: { start: st, end: et },
				events,
				...Option.match(Option.fromUndefinedOr(params.kind), {
					onNone: () => undefined,
					onSome: (kind) => ({ kind }),
				}),
				narrowed,
				...(Rec.isEmptyRecord(filters) ? undefined : { filters }),
				truncated: rows.length > QUERY_MAX || matched.length > limit,
			}
		}),
		render: (output) => {
			const { events } = output
			const customEvents = Arr.filter(events, (event) => event.kind === "custom")
			const suggested = Arr.map(customEvents.slice(0, 2), (event) => ({
				kind: "event",
				eventName: event.eventName,
			}))
			// The key every suggested step carries: a step without it would read as nobody.
			const keyed = customEvents.length > 0 ? customEvents.slice(0, 2) : events
			const sharedKey = Arr.findFirst(FUNNEL_KEYS, ([, countOf]) =>
				Arr.every(keyed, (event) => countOf(event) > 0),
			)
			const maxSessions = Num.ReducerMax.combineAll([0, ...Arr.map(events, (event) => event.sessions)])
			// Persons counts non-empty ids only, so none across many sessions means the ids are missing.
			const collapsed = maxSessions > 1 && Arr.every(events, (event) => event.persons === 0)
			// The window and people the suggested funnel has to keep to match the counts above it.
			const samePopulation = {
				key_by: Option.getOrUndefined(
					Option.filter(
						Option.map(sharedKey, ([key]) => key),
						(key) => key !== "person",
					),
				),
				...output.filters,
				start_time: output.timeRange.start,
				end_time: output.timeRange.end,
			}
			const expectsCustom = output.kind === undefined || output.kind === "custom"
			// Sent for the account alone, as a billing webhook does: no person key will ever count these.
			const accountOnly = Arr.filter(events, (event) => event.persons === 0 && event.groups > 0)
			return {
				...(collapsed
					? {
							notices: [
								'Persons is 0 while events span many sessions: the events carry no VisitorId or UserId. Person, visitor and user funnels cannot count them; use query_funnel key_by="session", or send a visitor/user id with the events.',
							],
						}
					: undefined),
				title: output.narrowed ? "Product events (matching)" : "Product events",
				scope: [
					["Time range", `${output.timeRange.start} to ${output.timeRange.end}`],
					["Kind", output.kind],
				],
				...(events.length === 0
					? {
							empty: {
								message: output.narrowed
									? `No product events matched among the ${QUERY_MAX} most frequent names in the window.`
									: "No product events matched.",
								hints: expectsCustom
									? [TRACK_HINT]
									: ["Widen start_time/end_time, or drop the filters."],
							},
						}
					: undefined),
				blocks:
					events.length === 0
						? []
						: [
								doc.table(
									["Event", "Kind", "Count", "Sessions", "Persons", "Groups"],
									Arr.map(events, (event) => [
										truncate(event.eventName, 60),
										event.kind,
										formatNumber(event.count),
										formatNumber(event.sessions),
										formatNumber(event.persons),
										formatNumber(event.groups),
									]),
								),
								...(accountOnly.length === 0
									? []
									: [
											doc.text(
												`${Arr.join(
													Arr.map(
														accountOnly.slice(0, 5),
														(event) => `\`${truncate(event.eventName, 40)}\``,
													),
													", ",
												)} ${accountOnly.length === 1 ? "carries" : "carry"} a group (account) id and no user or visitor id: counted by person ${accountOnly.length === 1 ? "it reads" : "they read"} as nobody. Count ${accountOnly.length === 1 ? "it" : "them"} by group: \`key_by="group"\` in query_funnel, query_cohort and query_retention, \`metric="groups"\` in query_data.`,
											),
										]),
								...(output.truncated
									? [
											doc.text(
												output.narrowed
													? `${formatNumber(events.length)} matches among the ${QUERY_MAX} most frequent names in the window; there may be more. Raise \`limit\`, or shorten the window.`
													: `The ${formatNumber(events.length)} most frequent names; more matched. Raise \`limit\`, or narrow with \`search\` or \`kind\`.`,
											),
										]
									: []),
								// Only a full, unfiltered list can say no custom event exists.
								...(customEvents.length === 0 &&
								!output.narrowed &&
								!output.truncated &&
								output.filters === undefined
									? [
											doc.text(
												"Only page views so far, no `track()` events. Page steps still work in `query_funnel`; custom events come from `maple.track(name, props)` in the browser SDK or `MapleEvents.track()` server-side.",
											),
										]
									: []),
							],
				next:
					// Two events with no key in common make no funnel.
					events.length === 0 || (suggested.length > 0 && Option.isNone(sharedKey))
						? []
						: [
								suggested.length > 0
									? doc.next(
											"query_funnel",
											{ steps_json: stringifyJson(suggested), ...samePopulation },
											"measure conversion between them",
										)
									: doc.next(
											"query_funnel",
											{
												steps_json: stringifyJson([
													{ kind: "page", pagePath: "/" },
													{ kind: "page", pagePath: "/pricing" },
												]),
												...samePopulation,
											},
											"a page-to-page funnel",
										),
							],
			}
		},
	})
}

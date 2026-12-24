/** What every MCP hub page shares, framework free: its links, its window words and the wider preset. */
import {
	KNOWN_MCP_CLIENTS,
	KNOWN_MCP_RPC_CLIENTS,
	type McpClientKind,
	UNKNOWN_MCP_CLIENT,
} from "@maple/domain/mcp-clients"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { presetLabel } from "@maple/ui/lib/time-preset"
import { chartBucketSecondsBetween } from "@maple/views/lib/infra-chart-units"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import type { TimeWindow } from "../../data/time-range"
import type { PresetValue } from "../../kit/time-controls"
import { AppRoute, hrefOf } from "../../route"
import type { McpServersSearch, TracesSearch } from "../../route/search"

export type Search = typeof McpServersSearch.Type
type TraceAttributeFilter = NonNullable<(typeof TracesSearch.Type)["attributeFilters"]>[number]

export const DEFAULT_MCP_PRESET: PresetValue = "24h"

/** The hub's five pages: the server list, a server, a tool, a server's sessions and one session. */
export type McpView =
	| Readonly<{ _tag: "Servers" }>
	| Readonly<{ _tag: "Server"; service: string }>
	| Readonly<{ _tag: "Tool"; service: string; tool: string }>
	| Readonly<{ _tag: "Sessions"; service: string }>
	| Readonly<{ _tag: "Session"; service: string; sessionId: string }>

const routeOfView = (view: McpView, search: Search): AppRoute => {
	switch (view._tag) {
		case "Servers":
			return AppRoute.McpServers({ search })
		case "Server":
			return AppRoute.McpServer({ serviceName: view.service, search })
		case "Tool":
			return AppRoute.McpServerTool({ serviceName: view.service, toolName: view.tool, search })
		case "Sessions":
			return AppRoute.McpServerSessions({ serviceName: view.service, search })
		case "Session":
			return AppRoute.McpServerSession({ serviceName: view.service, sessionId: view.sessionId, search })
	}
}

export const hrefOfView = (view: McpView, search: Search): string => hrefOf(routeOfView(view, search))

/** Only the window: what a link into another server, session or page carries. */
export const windowSearch = (search: Search): Search => ({
	startTime: search.startTime,
	endTime: search.endTime,
	timePreset: search.timePreset,
})

/** One session's page on its server, carrying only the window. */
export const sessionHref = (service: string, sessionId: string, search: Search): string =>
	hrefOfView({ _tag: "Session", service, sessionId }, windowSearch(search))

/** A tool's page, on the same window and client filters. */
export const toolHref = (service: string, tool: string, search: Search): string =>
	hrefOfView(
		{ _tag: "Tool", service, tool },
		{ ...search, q: undefined, metric: undefined, identity: undefined },
	)

/** The page of the end user a session belongs to, over the same window. */
export const userHref = (userId: string, search: Search): string =>
	hrefOf(AppRoute.UserDetail({ userId, search: windowSearch(search) }))

export type McpTracesTarget = Readonly<{
	service: string
	search: Search
	/** Defaults to `tools/call`. */
	method?: string | undefined
	/** Exact `gen_ai.tool.name`, or `null` to match spans with an absent/empty tool name. */
	tool?: string | null | undefined
	errorType?: string | undefined
	/** Match any of these `error.type` values (single uses exact equality; multiple use `or`). */
	errorTypes?: ReadonlyArray<string> | undefined
	/** When `true` and no `errorType`/`errorTypes` is given, matches any span carrying `error.type`. */
	failingOnly?: boolean | undefined
}>

type TraceAttributeClause = NonNullable<TraceAttributeFilter["or"]>[number]

const clientAttributeFilters = (clientName: string): ReadonlyArray<TraceAttributeFilter> => {
	if (clientName === UNKNOWN_MCP_CLIENT) {
		return [
			{ key: "vercel.rpc.client.name", value: "", matchMode: "exists" as const, negated: true },
			{ key: "user_agent.original", value: "", matchMode: "exists" as const, negated: true },
		]
	}
	const matchedRpc = Arr.filter(KNOWN_MCP_RPC_CLIENTS, (entry) => entry.name === clientName)
	const rpcMatches: ReadonlyArray<TraceAttributeClause> = Arr.map(matchedRpc, (entry) => ({
		key: "vercel.rpc.client.name",
		value: entry.value,
		matchMode: "contains" as const,
	}))
	const uaMatches: ReadonlyArray<TraceAttributeClause> = Arr.map(
		Arr.filter(KNOWN_MCP_CLIENTS, (entry) => entry.name === clientName),
		(entry) => ({ key: "user_agent.original", value: entry.prefix, matchMode: "contains" as const }),
	)
	const clauses: ReadonlyArray<TraceAttributeClause> =
		rpcMatches.length > 0 || uaMatches.length > 0
			? [...rpcMatches, ...uaMatches]
			: [
					{ key: "vercel.rpc.client.name", value: clientName },
					{ key: "user_agent.original", value: clientName, matchMode: "contains" as const },
				]
	const first = clauses[0]
	if (first === undefined) return []
	const rest = clauses.slice(1)
	const positive: TraceAttributeFilter = rest.length === 0 ? first : { ...first, or: rest }
	// `contains` is case-insensitive, matching SQL's `lower(vercel.rpc.client.name)`, so exclude any
	// longer known RPC label that contains a matched label (currently only `claude-code` for `claude`).
	const excludedRpc: ReadonlyArray<TraceAttributeFilter> = Arr.map(
		Arr.filter(
			KNOWN_MCP_RPC_CLIENTS,
			(other) =>
				other.name !== clientName &&
				Arr.some(matchedRpc, (entry) => Str.includes(entry.value)(other.value)),
		),
		(other) => ({
			key: "vercel.rpc.client.name",
			value: other.value,
			matchMode: "contains" as const,
			negated: true,
		}),
	)
	return [positive, ...excludedRpc]
}

const kindAttributeFilters = (kind: McpClientKind): ReadonlyArray<TraceAttributeFilter> => {
	if (kind === "unknown") {
		const nonUnknownRpc = Arr.filter(KNOWN_MCP_RPC_CLIENTS, (entry) => entry.kind !== "unknown")
		const nonUnknownUa = Arr.filter(KNOWN_MCP_CLIENTS, (entry) => entry.kind !== "unknown")
		return [
			...Arr.map(nonUnknownRpc, (entry) => ({
				key: "vercel.rpc.client.name",
				value: entry.value,
				matchMode: "contains" as const,
				negated: true,
			})),
			...Arr.map(nonUnknownUa, (entry) => ({
				key: "user_agent.original",
				value: entry.prefix,
				matchMode: "contains" as const,
				negated: true,
			})),
		]
	}
	const rpcMatches: ReadonlyArray<TraceAttributeClause> = Arr.map(
		Arr.filter(KNOWN_MCP_RPC_CLIENTS, (entry) => entry.kind === kind),
		(entry) => ({ key: "vercel.rpc.client.name", value: entry.value, matchMode: "contains" as const }),
	)
	const uaMatches: ReadonlyArray<TraceAttributeClause> = Arr.map(
		Arr.filter(KNOWN_MCP_CLIENTS, (entry) => entry.kind === kind),
		(entry) => ({ key: "user_agent.original", value: entry.prefix, matchMode: "contains" as const }),
	)
	const clauses: ReadonlyArray<TraceAttributeClause> = [...rpcMatches, ...uaMatches]
	const first = clauses[0]
	if (first === undefined) return []
	const rest = clauses.slice(1)
	return [rest.length === 0 ? first : { ...first, or: rest }]
}

/** `/traces` pre-filtered to matching MCP server spans over the same time window. */
export const tracesHref = (target: McpTracesTarget): string => {
	const scopedToToolbar = target.method === undefined
	const queryTool = scopedToToolbar ? blankToUndefined(target.search.q) : undefined
	const selectedClient = scopedToToolbar ? blankToUndefined(target.search.client) : undefined
	const selectedKind = scopedToToolbar ? target.search.kind : undefined
	const nonEmptyErrorTypes = Arr.filter(target.errorTypes ?? [], (value) => value !== "")
	const errorFilter: ReadonlyArray<TraceAttributeFilter> =
		target.errorType !== undefined && target.errorType !== ""
			? [{ key: "error.type", value: target.errorType }]
			: nonEmptyErrorTypes.length === 1 && nonEmptyErrorTypes[0] !== undefined
				? [{ key: "error.type", value: nonEmptyErrorTypes[0] }]
				: nonEmptyErrorTypes.length > 1 && nonEmptyErrorTypes[0] !== undefined
					? [
							{
								key: "error.type",
								value: nonEmptyErrorTypes[0],
								or: Arr.map(nonEmptyErrorTypes.slice(1), (value) => ({
									key: "error.type",
									value,
								})),
							},
						]
					: target.failingOnly === true || (scopedToToolbar && target.search.failing === true)
						? [{ key: "error.type", value: "", matchMode: "exists" as const }]
						: []
	const toolFilter: ReadonlyArray<TraceAttributeFilter> =
		target.tool === null
			? [{ key: "gen_ai.tool.name", value: "", matchMode: "exists" as const, negated: true }]
			: target.tool !== undefined && target.tool !== ""
				? [{ key: "gen_ai.tool.name", value: target.tool }]
				: queryTool !== undefined
					? [{ key: "gen_ai.tool.name", value: queryTool, matchMode: "contains" as const }]
					: []
	const clientFilter: ReadonlyArray<TraceAttributeFilter> =
		selectedClient !== undefined ? clientAttributeFilters(selectedClient) : []
	const kindFilter: ReadonlyArray<TraceAttributeFilter> =
		selectedKind !== undefined ? kindAttributeFilters(selectedKind) : []
	const attributeFilters: Array<TraceAttributeFilter> = [
		{ key: "mcp.method.name", value: target.method ?? "tools/call" },
		...toolFilter,
		...clientFilter,
		...kindFilter,
		...errorFilter,
	]
	return hrefOf(
		AppRoute.Traces({
			search: {
				...windowSearch(target.search),
				timePreset: shownPreset(target.search),
				services: [target.service],
				rootOnly: false,
				attributeFilters,
			},
		}),
	)
}

/** What travels between a server's tabs: the window, the client selection and failing-only, not the search box. */
export const tabSearch = (search: Search): Search => ({
	...windowSearch(search),
	client: search.client,
	kind: search.kind,
	failing: search.failing,
})

export const bucketSecondsOf = (window: TimeWindow): number =>
	chartBucketSecondsBetween(toEpochMs(window.startTime), toEpochMs(window.endTime))

/** A blank box is no filter; the API takes at most 200 characters. */
export const blankToUndefined = (value: string | undefined): string | undefined => {
	const trimmed = value === undefined ? "" : Str.slice(0, 200)(Str.trim(value))
	return trimmed === "" ? undefined : trimmed
}

const DAY_MS = 86_400_000
const WIDER_PRESETS = [
	["1w", Num.multiply(7, DAY_MS)],
	["1mo", Num.multiply(30, DAY_MS)],
	["3mo", Num.multiply(90, DAY_MS)],
] as const

/**
 * The quiet window's way out, none past three months: the preset after the one shown, else the first
 * longer than the window. A preset's window is snapped, so its length alone can fall short of it.
 */
export const widerPreset = (window: TimeWindow | null, preset: string | undefined): string | undefined => {
	const shown = Arr.findFirstIndex(WIDER_PRESETS, ([name]) => name === preset)
	if (Option.isSome(shown)) return WIDER_PRESETS[Num.increment(shown.value)]?.[0]
	const length = window === null ? 0 : Num.subtract(toEpochMs(window.endTime), toEpochMs(window.startTime))
	return Option.getOrUndefined(
		Option.map(
			Arr.findFirst(WIDER_PRESETS, ([, ms]) => ms > Num.multiply(length, 1.01)),
			([name]) => name,
		),
	)
}

/** The preset the page shows, or none for a custom range. */
export const shownPreset = (search: Search): string | undefined =>
	search.startTime === undefined ? (search.timePreset ?? DEFAULT_MCP_PRESET) : undefined

/** A bucket width as `1d`, `6h`, `1h 45m` or `15m`: chart buckets are whole minutes, not always whole hours. */
export const bucketLabel = (seconds: number): string => {
	const days = Math.floor(Num.divideUnsafe(seconds, 86_400))
	const hours = Math.floor(Num.divideUnsafe(Num.remainder(seconds, 86_400), 3_600))
	const minutes = Num.round(Num.divideUnsafe(Num.remainder(seconds, 3_600), 60), 0)
	const parts = [days > 0 ? `${days}d` : "", hours > 0 ? `${hours}h` : "", minutes > 0 ? `${minutes}m` : ""]
	return (
		Arr.join(
			Arr.filter(parts, (part) => part !== ""),
			" ",
		) || "1m"
	)
}

/** The window the page reads: where it starts, its name and its bucket width. */
export type McpWindowWords = Readonly<{ startMs: number; label: string; bucketLabel: string }>

export const windowWordsOf = (search: Search, window: TimeWindow | null): McpWindowWords | undefined =>
	window === null
		? undefined
		: {
				startMs: toEpochMs(window.startTime),
				label:
					search.startTime === undefined
						? presetLabel(search.timePreset ?? DEFAULT_MCP_PRESET)
						: "Selected range",
				bucketLabel: bucketLabel(bucketSecondsOf(window)),
			}

/** "last 24 hours": the window's name inside a sentence. */
export const windowPhrase = (window: McpWindowWords): string => Str.replace(/^Last /, "last ")(window.label)

/** The quiet states' way out, as its button reads; none at the widest window the page offers. */
export const widenLabel = (window: TimeWindow | null, search: Search): string | undefined =>
	Option.getOrUndefined(
		Option.map(
			Option.fromUndefinedOr(widerPreset(window, shownPreset(search))),
			(preset) => `Show the ${Str.toLowerCase(presetLabel(preset))}`,
		),
	)

/** The search a widened window navigates to. */
export const widenedSearch = (window: TimeWindow | null, search: Search): Search | undefined =>
	Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(widerPreset(window, shownPreset(search))), (preset) => ({
			...search,
			startTime: undefined,
			endTime: undefined,
			timePreset: preset,
		})),
	)

/** The request key's window: the range and the bucket width it is read at. */
export const windowArgs = (window: TimeWindow) => ({
	startTime: window.startTime,
	endTime: window.endTime,
	bucketSeconds: bucketSecondsOf(window),
})

/** Every hub page's first crumb, back to the server list. */
export const SERVERS_CRUMB = { label: "MCP servers", href: "/mcp-servers" }

/** A server's crumb, to its overview. */
export const serverCrumb = (service: string) => ({
	label: service,
	href: `/mcp-servers/${encodeURIComponent(service)}`,
})

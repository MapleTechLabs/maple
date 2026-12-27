import { Number as Num, Effect, Schema, Array as Arr, Option } from "effect"
import { UsersListCursor, UsersListRequest } from "@maple/domain/http"
import { ListUsersOutput } from "@maple/mcp-outputs"
import { formatWarehouseDateTime } from "@maple/query-engine"
import { UsersReadService } from "@maple/backend-observability/users/UsersReadService"
import { McpInvalidInputError, type McpToolRegistrar } from "./types"
import { CurrentMcpTenant } from "../tenant"
import { MCP_DISCOVERY_MAX_HOURS } from "../lib/time"
import { formatNumber } from "../lib/format"
import type { UserChannel } from "@maple/domain/http"
import { warehouseReadToMcpHandlers } from "../lib/map-warehouse-error"
import { decodeUsersRequest, groupLabel, listFilter, nameAndEmail, userLabel } from "../lib/users"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"
import { PROPERTY_FILTER_FIELDS, propertyFilterArgs, propertyFiltersOf } from "../lib/attribute-filters"

/** Each channel's share of the user's classified requests, most first: `mcp 92%, web 8%`. */
const channelSplit = (channels: ReadonlyArray<UserChannel>): string => {
	const total = Arr.reduce(channels, 0, (sum, entry) => Num.sum(sum, entry.requests))
	return total === 0
		? "-"
		: Arr.join(
				Arr.map(
					channels,
					(entry) =>
						`${entry.channel} ${Num.round(Num.multiply(Num.divideUnsafe(entry.requests, total), 100), 0)}%`,
				),
				", ",
			)
}

const TOOL = "list_users"
const WINDOW = P.timeWindow({ defaultHours: Num.multiply(24, 7), maxHours: MCP_DISCOVERY_MAX_HOURS })

const decodeCursor = Schema.decodeUnknownEffect(UsersListCursor)
const encodeCursor = Schema.encodeSync(UsersListCursor)

type Filters = typeof ListUsersOutput.Type.filters

/** The filters as the parameters that set them, so a next page repeats the call. */
const filterArgs = (filters: Filters) => ({
	namespaces: filters.namespaces,
	search: filters.search,
	has_errors: filters.hasErrors,
	groups: filters.groups,
	user_property_filters: filters.userPropertyFilters,
})

export function registerListUsersTool(server: McpToolRegistrar) {
	server.define({
		name: TOOL,
		title: "List Users",
		description:
			"List the end users of the org's own apps: people identified with `identify()` or a `user.id` span attribute. One row per user, most recently seen first, with sessions, requests, errors, where the requests came from (web, mobile, api, mcp) and which signals carry them (replay, events, mcp, traces, logs). Open one with `inspect_user`. Accounts and signups in a connected auth system (Clerk) are a data source: `list_data_sources`, listed when the org has data sources.",
		parameters: Schema.Struct({
			...WINDOW.fields,
			namespaces: P.optionalList(
				"Only users seen under these service namespaces (`service.namespace`)",
			),
			search: P.optionalText("Part of a user's id, name or email (case-insensitive)"),
			has_errors: P.optionalFlag("Only users with errors or failed requests in the window"),
			groups: P.optionalList("Only users in these group ids (`identify()` group)"),
			user_property_filters: PROPERTY_FILTER_FIELDS.user_property_filters,
			limit: P.limit({ default: 25, max: 100, noun: "users" }),
			cursor: P.optionalText("The `nextCursor` from a previous page, to read the next one"),
		}),
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		scopeFamily: "users",
		phrases: ["Listing users"],
		handler: Effect.fn("McpTool.listUsers")(function* (params) {
			const { st, et } = yield* WINDOW.resolve(params, TOOL)
			const { limit } = params
			const namespaces = listFilter(params.namespaces)
			const groups = listFilter(params.groups)
			const { userPropertyFilters } = yield* propertyFiltersOf(params)
			const propertyArgs = propertyFilterArgs(params)
			const tenant = yield* CurrentMcpTenant
			yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId, "maple.users.limit": limit })

			const after =
				params.cursor === undefined
					? undefined
					: yield* decodeCursor(params.cursor).pipe(
							Effect.mapError(
								() =>
									new McpInvalidInputError({
										message: `Invalid cursor: pass the \`nextCursor\` value from a previous ${TOOL} page unchanged.`,
										parameter: "cursor",
									}),
							),
						)
			const request = yield* decodeUsersRequest(UsersListRequest, TOOL, {
				startTime: st,
				endTime: et,
				limit,
				...Option.match(Option.fromUndefinedOr(after), {
					onNone: () => undefined,
					onSome: (after) => ({ after }),
				}),
				...Option.match(Option.fromUndefinedOr(namespaces), {
					onNone: () => undefined,
					onSome: (namespaces) => ({ namespaces }),
				}),
				...Option.match(Option.fromUndefinedOr(params.search), {
					onNone: () => undefined,
					onSome: (search) => ({ search }),
				}),
				...(params.has_errors === true && { hasErrors: true }),
				...Option.match(Option.fromUndefinedOr(groups), {
					onNone: () => undefined,
					onSome: (groups) => ({ groups }),
				}),
				...Option.match(Option.fromUndefinedOr(userPropertyFilters), {
					onNone: () => undefined,
					onSome: (userPropertyFilters) => ({ userPropertyFilters }),
				}),
			})
			const reads = yield* UsersReadService
			const response = yield* reads
				.list(tenant, request, { topRoutes: true })
				.pipe(Effect.catchTags(warehouseReadToMcpHandlers(TOOL)))
			// The read's lookahead hands back the keyset after its last row while another page exists.
			const users = response.users
			const nextCursor = Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(response.next), (next) => encodeCursor(next)),
			)
			yield* Effect.annotateCurrentSpan("result.rowCount", users.length)
			return {
				timeRange: { start: st, end: et },
				users,
				limit,
				...Option.match(Option.fromUndefinedOr(nextCursor), {
					onNone: () => undefined,
					onSome: (nextCursor) => ({ nextCursor }),
				}),
				filters: {
					...Option.match(Option.fromUndefinedOr(namespaces), {
						onNone: () => undefined,
						onSome: (namespaces) => ({ namespaces }),
					}),
					...Option.match(Option.fromUndefinedOr(params.search), {
						onNone: () => undefined,
						onSome: (search) => ({ search }),
					}),
					...(params.has_errors === true && { hasErrors: true }),
					...Option.match(Option.fromUndefinedOr(groups), {
						onNone: () => undefined,
						onSome: (groups) => ({ groups }),
					}),
					...Option.match(Option.fromUndefinedOr(propertyArgs.user_property_filters), {
						onNone: () => undefined,
						onSome: (user_property_filters) => ({
							userPropertyFilters: user_property_filters,
						}),
					}),
				},
			}
		}),
		render: (output) => {
			const { users } = output
			const window = { start_time: output.timeRange.start, end_time: output.timeRange.end }
			return {
				title: "Users",
				scope: [
					["Time range", `${output.timeRange.start} to ${output.timeRange.end}`],
					["Namespaces", output.filters.namespaces?.join(", ")],
					["Search", output.filters.search],
					["User properties", output.filters.userPropertyFilters],
				],
				...(users.length === 0
					? {
							empty: {
								message: "No identified users matched.",
								hints: [
									"Widen start_time/end_time, or drop filters.",
									"Users appear once an app calls identify() or sets the user.id span attribute.",
									"Accounts and signups in a connected system such as Clerk: list_data_sources, when the org has data sources.",
								],
							},
						}
					: undefined),
				blocks:
					users.length === 0
						? []
						: [
								doc.table(
									[
										"User",
										"Name / email",
										"Group",
										"Last seen",
										"Sessions",
										"Requests",
										"Errors",
										"Channels",
										"Signals",
									],
									Arr.map(users, (user) => [
										user.userId,
										nameAndEmail(user),
										groupLabel(user) ?? "-",
										formatWarehouseDateTime(user.lastSeenMs),
										formatNumber(user.sessions),
										formatNumber(user.requests),
										formatNumber(user.errors),
										channelSplit(user.channels),
										Arr.join(user.signals, ", "),
									]),
								),
							],
				...(output.nextCursor === undefined
					? undefined
					: {
							truncation: {
								shown: users.length,
								noun: "users (more match)",
								next: doc.next(
									TOOL,
									{
										...window,
										...filterArgs(output.filters),
										limit: output.limit,
										cursor: output.nextCursor,
									},
									"next page",
								),
							},
						}),
				next: Arr.map(
					users
						.toSorted((a, b) =>
							b.errors !== a.errors
								? Num.subtract(b.errors, a.errors)
								: Num.subtract(b.lastSeenMs, a.lastSeenMs),
						)
						.slice(0, 3),
					(user) =>
						doc.next(
							"inspect_user",
							{ user_id: user.userId, ...window, namespaces: output.filters.namespaces },
							user.errors > 0
								? `what went wrong for ${userLabel(user)}`
								: `what ${userLabel(user)} did`,
						),
				),
			}
		},
	})
}

// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/mcp`: the same MCP tab as `/settings/mcp`, standalone, beside the settings nav. */
import * as Policy from "@maple/domain/policy"
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Array as Arr, Clock, Effect, Schema } from "effect"
import { absurd } from "effect/Function"
import { AsyncResult } from "effect/reactivity"
import { settingsTabLabels, visibleSections } from "../../../../page/settings/nav"
import { AppRoute, hrefOf } from "../../../../route"
import { appRequestsLayer, CloseRailSheet } from "../../../app-requests"
import { reportRails } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage, railSheetsOf } from "../../../kit/DashboardPage"
import { NavShell, type NavShellSection } from "../../../kit/NavShell"
import type { PageRails } from "../../../outbox"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { McpTab, mcpTabLayers } from "./McpTab"
import { MCP_DESCRIPTION } from "./view"

export const McpPageProps = nativePageProps({})

export const McpPageMessage = UiSchema.TaggedEnum({
	ReadClock: { nowMs: Schema.Number },
	ClosedRailSheet: {},
})

/** The clock, read once on entry for the connections' times. */
export const ReadMcpClock = Command.make("mcp/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => McpPageMessage.ReadClock({ nowMs })),
)

/** The settings rail as a filter rail, named like the Foldkit page's. */
const SETTINGS_RAIL: PageRails = { filters: { label: "Settings" }, right: false }

/** The settings nav as links: this page does not read the org flags, so data rows it can't confirm stay hidden. */
export const settingsNav = (
	isClerk: boolean,
	grants: ReadonlyArray<Policy.Permission>,
): ReadonlyArray<NavShellSection<never>> =>
	Arr.map(
		visibleSections({ isClerk, grants, canAccessDataPlatform: false, hasDataSources: false }),
		(section) => ({
			...section,
			items: Arr.map(section.items, (row) =>
				row.kind === "link"
					? row
					: {
							...row,
							kind: "link" as const,
							// The MCP row is this page: a Settings tab would rebuild it without a just-made key.
							href:
								row.id === "mcp"
									? hrefOf(AppRoute.Mcp())
									: hrefOf(AppRoute.Settings({ search: { tab: row.id } })),
						},
			),
		}),
	)

/**
 * The page around a given tab component (a seeded one in tests and labs), its clock at `entryNowMs`
 * until it reads the real one.
 */
export const makeMcpPage = (tab: typeof McpTab, entryNowMs = 0) =>
	Html.component({
		name: "McpPage",
		props: McpPageProps,
		model: Schema.Struct({ nowMs: Schema.Number }),
		message: McpPageMessage,
		queries: {
			// Self-hosted mode has no session and holds every permission.
			grants: {
				query: ReadSessionGrants,
				args: ({ props }) =>
					props.context.requiresSession ? { orgId: props.context.orgId } : undefined,
			},
		},
	}).make({
		init: ($) => $.set({ nowMs: entryNowMs }).run(ReadMcpClock.make({})),
		update: {
			ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
			ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
		},
		subscriptions: () => [reportRails(SETTINGS_RAIL)],
		view: (h, model) => {
			const grants = !h.props.context.requiresSession
				? Policy.allPermissions
				: AsyncResult.isSuccess(h.queries.grants)
					? (h.queries.grants.value ?? [])
					: []
			return DashboardPage(
				h,
				{
					title: settingsTabLabels.mcp,
					description: MCP_DESCRIPTION,
					width: "settings",
					filtersLabel: "Settings",
					filters: NavShell(
						h,
						settingsNav(h.props.context.requiresSession, grants),
						"mcp",
						absurd<never>,
					),
					rails: railSheetsOf(h.props, McpPageMessage.ClosedRailSheet()),
				},
				[
					tab(h, {
						key: "mcp-page",
						props: {
							orgId: h.props.context.orgId,
							grants,
							nowMs: model.nowMs,
							timeZone: h.props.context.timeZone,
						},
					}),
				],
			)
		},
	})

export const McpPageNoDeps = makeMcpPage(McpTab)

export const McpPage = McpPageNoDeps.pipe(
	Component.provide([ReadSessionGrants.layer, ...mcpTabLayers, ...appRequestsLayer]),
)

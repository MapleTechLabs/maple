/** `/mcp`: the same MCP tab as `/settings/mcp`, standalone, beside the settings nav. */
import * as Policy from "@maple/domain/policy"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Array as Arr, Clock, Effect, Schema } from "effect"
import { absurd } from "effect/Function"
import { AsyncResult } from "effect/reactivity"
import { settingsTabLabels, visibleSections } from "../page/nav"
import { AppRoute, hrefOf } from "../../../route"
import { appRequestsLayer, CloseRailSheet } from "../../../app-requests"
import { reportRails } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage, railSheetsOf } from "../../../kit/DashboardPage"
import { NavShell, type NavShellSection } from "../../../kit/NavShell"
import type { PageRails } from "../../../outbox"
import { ReadSettingsSession, type SettingsSession } from "../../../queries/settings-session"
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

/** The settings nav as links. This page does not read the customer, so the data platform row stays hidden. */
export const settingsNav = (
	isClerk: boolean,
	session: Pick<SettingsSession, "grants" | "hasDataSources" | "hasMigrations">,
): ReadonlyArray<NavShellSection<never>> =>
	Arr.map(
		visibleSections({
			isClerk,
			grants: session.grants,
			canAccessDataPlatform: false,
			hasDataSources: session.hasDataSources,
			hasMigrations: session.hasMigrations,
		}),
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

type NavSession = Parameters<typeof settingsNav>[1]

const SELF_HOSTED: NavSession = { grants: Policy.allPermissions, hasDataSources: true, hasMigrations: true }
const UNREAD: NavSession = { grants: [], hasDataSources: false, hasMigrations: false }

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
			session: {
				query: ReadSettingsSession,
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
			const session = !h.props.context.requiresSession
				? SELF_HOSTED
				: AsyncResult.isSuccess(h.queries.session)
					? h.queries.session.value
					: UNREAD
			return DashboardPage(
				h,
				{
					title: settingsTabLabels.mcp,
					description: MCP_DESCRIPTION,
					width: "settings",
					filtersLabel: "Settings",
					filters: NavShell(
						h,
						settingsNav(h.props.context.requiresSession, session),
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
							grants: session.grants,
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
	Component.provide([ReadSettingsSession.layer, ...mcpTabLayers, ...appRequestsLayer]),
)

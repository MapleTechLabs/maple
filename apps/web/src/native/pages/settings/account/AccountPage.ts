// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/account`: the account nav rail and the active tab. Clerk only; self-hosted has a single root
 * pseudo-user and is sent on to `/settings`. A tab switch drops the old tab's state.
 */
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Clock, Effect, Schema } from "effect"
import { isClerkAuthEnabled } from "../../../../platform/auth-mode"
import { AccountSearch } from "../../../../route/search"
import { AppRoute, hrefOf } from "../../../../route"
import type { BreadcrumbEntry } from "../../../breadcrumb"
import { appRequestsLayer, CloseRailSheet, Navigate } from "../../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage, railSheetsOf } from "../../../kit/DashboardPage"
import { NavShell } from "../../../kit/NavShell"
import type { PageRails } from "../../../outbox"
import {
	type AccountTab,
	AccountTabValue,
	accountNavSections,
	accountTabDescriptions,
	accountTabLabels,
	resolveActiveAccountTab,
} from "./nav"
import { ACCOUNT_TABS, accountTabsLayers, type AccountTabs } from "./tabs"

export const AccountPageProps = nativePageProps({ search: AccountSearch })
export type AccountPageProps = typeof AccountPageProps.Type

export const AccountPageModel = Schema.Struct({
	/** The clock at entry, for relative times. */
	nowMs: Schema.Number,
})
export type AccountPageModel = typeof AccountPageModel.Type

export const AccountPageMessage = UiSchema.TaggedEnum({
	ReadClock: { nowMs: Schema.Number },
	ClickedTab: { tab: AccountTabValue },
	ClosedRailSheet: {},
})
export type AccountPageMessage = typeof AccountPageMessage.Type
const Msg = AccountPageMessage

export const ReadAccountClock = Command.make("account/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => Msg.ReadClock({ nowMs })),
)

/** The nav rail as a filter rail, named like the Foldkit page's. */
const ACCOUNT_RAIL: PageRails = { filters: { label: "Account settings" }, right: false }

export const accountBreadcrumbs = (tab: AccountTab): ReadonlyArray<BreadcrumbEntry> => [
	{ label: "Account", href: "/account" },
	{ label: accountTabLabels[tab] },
]

const activeTabOf = (props: AccountPageProps): AccountTab => resolveActiveAccountTab(props.search.tab)

const TabContent = (
	h: Html.H<AccountPageMessage>,
	tabs: AccountTabs,
	tab: AccountTab,
	nowMs: number,
	timeZone: string,
	orgId: string,
) => {
	// Each tab mounts under its own key, so a switch drops the old one's state as the Foldkit page did.
	switch (tab) {
		case "profile":
			return tabs.profile(h, { key: "profile", props: {} })
		case "password":
			return tabs.password(h, { key: "password", props: {} })
		case "emails":
			return tabs.emails(h, { key: "emails", props: {} })
		case "passkeys":
			return tabs.passkeys(h, { key: "passkeys", props: { nowMs, timeZone } })
		case "connections":
			return tabs.connections(h, { key: "connections", props: {} })
		case "sessions":
			return tabs.sessions(h, { key: "sessions", props: { nowMs, timeZone } })
		case "two-factor":
			return tabs.twoFactor(h, { key: "two-factor", props: {} })
		case "email-preferences":
			return tabs.emailPreferences(h, { key: "email-preferences", props: { orgId } })
	}
}

/**
 * The page around given tab components (seeded ones in tests and labs), its clock at `entryNowMs`
 * until read; `isClerk` is the app's auth mode, which tests and labs set.
 */
export const makeAccountPage = (tabs: AccountTabs, entryNowMs = 0, isClerk = isClerkAuthEnabled) =>
	Html.component({
		name: "AccountPage",
		props: AccountPageProps,
		model: AccountPageModel,
		message: Msg,
	}).make({
		init: ($) =>
			isClerk
				? $.set({ nowMs: entryNowMs }).run(ReadAccountClock.make({}))
				: // Self-hosted has nothing to manage here.
					$.set({ nowMs: entryNowMs }).run(
						Navigate.make({ url: hrefOf(AppRoute.Settings({ search: {} })), isReplace: true }),
					),
		update: {
			ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
			ClickedTab: ($, { tab }) =>
				$.run(
					Navigate.make({ url: hrefOf(AppRoute.Account({ search: { tab } })), isReplace: false }),
				),
			ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
		},
		subscriptions: ($) => [
			reportRails(ACCOUNT_RAIL),
			reportBreadcrumbs(accountBreadcrumbs(activeTabOf($.props))),
		],
		view: (h, model) => {
			if (!isClerk) return DashboardPage(h, {}, [])
			const tab = activeTabOf(h.props)
			return DashboardPage(
				h,
				{
					title: accountTabLabels[tab],
					description: accountTabDescriptions[tab],
					filtersLabel: "Account settings",
					filters: NavShell(h, accountNavSections, tab, (next) => Msg.ClickedTab({ tab: next })),
					width: "settings",
					rails: railSheetsOf(h.props, Msg.ClosedRailSheet()),
				},
				[TabContent(h, tabs, tab, model.nowMs, h.props.context.timeZone, h.props.context.orgId)],
			)
		},
	})

export const AccountPageNoDeps = makeAccountPage(ACCOUNT_TABS)

export const AccountPage = AccountPageNoDeps.pipe(
	Component.provide([...accountTabsLayers, ...appRequestsLayer]),
)

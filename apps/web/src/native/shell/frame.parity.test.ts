// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The shell frame (sidebar, inset, top bar, page body, update pill and the mobile sheet and open-menu
// layers), held to what the Foldkit shell draws (`shell/view` `frameView`, `sheetLayerView`,
// `menuLayerView`): `__parity__/frame-<state>.html`.
import { Html } from "@effect/ui/html"
import { initialsFrom } from "@maple/ui/lib/initials"
import { componentHtml, foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Layer, Option, Record as Rec, Schema } from "effect"
import { AsyncData } from "foldkit"
import { withViewInputs } from "foldkit/scene"
import { describe, expect, it } from "vitest"
import { isSameMenu } from "../../shell/menus"
import type { Menu, Message as ShellMessage } from "../../shell/message"
import { type Model, shellAudience } from "../../shell/model"
import { onCallStatusOf } from "../../shell/oncall"
import { frameView, menuLayerView, sheetLayerView } from "../../shell/view"
import { shellNavGroups, surfacesOf } from "../../shell/view-nav"
import { pinnedNamespaceOf, userImageOf, userNameOf } from "../../shell/view-sidebar"
import { OrgSwitcherLayout, OrgSwitcherNoDeps } from "../kit/OrgSwitcher"
import { CreateOrganization, SwitchOrganization } from "../kit/org-switcher-messages"
import { ConnectPopover } from "./ConnectPanel"
import { BREADCRUMBS, FRAME_STATES, type FrameState, frameModelOf, pageAttributesOf } from "./frame-fixtures"
import { MobileNavSheet, OpenMenuLayer, ShellFrame, type SidebarRegions } from "./Frame"
import { NavGroups } from "./NavGroups"
import { OnCallPill, type RailTip } from "./OnCallPill"
import { PinnedDashboards } from "./PinnedDashboards"
import { RightSheetTrigger, FilterSheetTrigger } from "./RailTriggers"
import { MenuContent } from "./ShellMenus"
import { SearchRow, SelfHostedOrgSwitcher, ShellSidebarFooter, ShellSidebarHeader } from "./ShellAccount"
import {
	InviteToSupportChannel,
	ReadSupportChannel,
	RetrySupportChannel,
	SupportChannelDialogNoDeps,
} from "./SupportChannelDialog"
import { Topbar } from "./Topbar"

const foldkit = (state: FrameState) => {
	const model = frameModelOf(state)
	return foldkitHtml<ShellMessage>((h) => {
		const overlay = { currentPath: state.currentPath, clerk: state.clerk }
		return h.div(
			[],
			[
				withViewInputs(frameView, {
					currentPath: state.currentPath,
					clerk: state.clerk,
					breadcrumbs: BREADCRUMBS,
					page: () =>
						h.main(
							Arr.map(pageAttributesOf(state), ([name, value]) => h.Attribute(name, value)),
							["Page"],
						),
					topbarActions: () => h.div([h.DataAttribute("slot", "page-actions")], []),
				})()(model, h),
				withViewInputs(sheetLayerView, overlay)()(model, h),
				withViewInputs(menuLayerView, overlay)()(model, h),
			],
		)
	})
}

type H = Html.H<string>

/** What the frame's components ask for: faked below, nothing runs in a render. */
type Deps =
	| SwitchOrganization
	| CreateOrganization
	| ReadSupportChannel
	| RetrySupportChannel
	| InviteToSupportChannel

const isRail = (model: Model) => !model.isSidebarOpen && !model.isMobile

const trigger = (model: Model) => ({
	isOpen: (menu: Menu) => Option.exists(model.openMenu, (open) => isSameMenu(open.menu, menu)),
	onToggle: (menu: Menu) => `toggle:${menu._tag}`,
})

const headerOf = (h: H, state: FrameState, model: Model, tip: RailTip) =>
	ShellSidebarHeader(
		h,
		state.clerk === null
			? SelfHostedOrgSwitcher(h, Option.getOrNull(pinnedNamespaceOf(model)), trigger(model))
			: OrgSwitcherNoDeps(h, {
					key: "shell-clerk-org-switcher",
					props: {
						id: "shell-clerk-org-switcher",
						memberships: state.clerk.memberships,
						activeOrgId: null,
						name: "Select Organization",
						layout: OrgSwitcherLayout.Sidebar({ imageUrl: "", pinned: null, regionSuffix: "" }),
						namespaceScope: { pinned: null, observed: [], isLoading: true },
					},
				}),
		SearchRow(h, tip, "search"),
	)

const regionsOf = (h: H, state: FrameState, model: Model, tip: RailTip): SidebarRegions<string, Deps> => {
	const name = userNameOf(state.clerk)
	return {
		header: headerOf(h, state, model, tip),
		nav: [
			...NavGroups(h, {
				groups: shellNavGroups(state.clerk),
				currentPath: state.currentPath,
				isSidebarOpen: model.isSidebarOpen,
				isMobile: model.isMobile,
				collapsedNavGroups: model.collapsedNavGroups,
				surfaces: surfacesOf(model),
				alertsInboxCount: model.alertsInboxCount,
				tip,
				openSectionMenu: null,
				onToggleGroup: (groupId) => `group:${groupId}`,
				onToggleSectionMenu: (title) => `menu:${title}`,
			}),
			...PinnedDashboards(h, {
				dashboards: Option.getOrNull(AsyncData.getData(model.dashboards)),
				favorites: model.dashboardFavorites,
				currentPath: state.currentPath,
			}),
		],
		footer: ShellSidebarFooter(h, {
			currentPath: state.currentPath,
			isOperator: shellAudience(state.clerk) === "operator",
			tip,
			trigger: trigger(model),
			user: {
				name,
				initials: state.clerk === null ? "RT" : initialsFrom(name),
				imageUrl: userImageOf(state.clerk),
			},
			iosPrompt: [],
			onCall: Option.match(AsyncData.getData(model.onCall), {
				onNone: () => [],
				onSome: (snapshot) =>
					OnCallPill(h, {
						status: onCallStatusOf(snapshot, model.onCallNowMs),
						tip,
						isRail: isRail(model),
					}),
			}),
		}),
	}
}

const railTriggersOf = (h: H, state: FrameState) =>
	state.rails === null
		? []
		: [
				...(state.rails.filters === null
					? []
					: [FilterSheetTrigger(h, state.rails.filters, "filters")]),
				...(state.rails.right ? [RightSheetTrigger(h, "context")] : []),
			]

const effectUiView = (h: H, state: FrameState) => {
	const model = frameModelOf(state)
	const page = h.main.attrs(Rec.fromEntries(pageAttributesOf(state))).children("Page")
	return h.div.children(
		ShellFrame<string, Deps>(h, {
			isMobile: model.isMobile,
			isSidebarOpen: model.isSidebarOpen,
			isSidebarToggleInstant: model.isSidebarToggleInstant,
			isMobileNavOpen: model.isMobileNavOpen,
			sidebar: (tip) => regionsOf(h, state, model, tip),
			topbar: Topbar(h, {
				isSidebarOpen: model.isSidebarOpen,
				onToggleSidebar: "toggle-sidebar",
				breadcrumbs: BREADCRUMBS,
				trial: null,
				sourceLink: null,
				checklist: null,
				connect:
					state.currentPath === "/sources" || shellAudience(state.clerk) !== "operator"
						? null
						: // Closed: the panel's body is not drawn.
							ConnectPopover(
								h,
								{ open: false, onOpenChange: (open) => `connect:${open}` },
								h.text(""),
							),
				railTriggers: model.isFilterCollapsed ? railTriggersOf(h, state) : [],
				pageActions: h.div.attrs({ "data-slot": "page-actions" }),
			}),
			banners: [],
			page,
			isAppOutdated: model.isAppOutdated,
			onReload: "reload",
			supportChannel:
				state.clerk === null
					? null
					: SupportChannelDialogNoDeps(h, {
							key: "shell-support-channel",
							props: { orgId: "org_acme", open: false, email: "ana@acme.com" },
						}),
		}),
		model.isMobile &&
			model.isMobileNavOpen &&
			MobileNavSheet(h, {
				regions: regionsOf(h, state, model, (builder) => builder),
				onDismiss: "dismiss",
			}),
		Option.match(model.openMenu, {
			onNone: () => null,
			onSome: ({ menu, maybePosition }) =>
				OpenMenuLayer(h, {
					menu,
					maybePosition,
					content: MenuContent(h, menu, {
						theme: model.theme,
						user: null,
						namespaces: {
							pinned: pinnedNamespaceOf(model),
							observed: [],
							isLoading: true,
							query: model.namespaceQuery,
						},
						groups: shellNavGroups(state.clerk),
						surfaces: surfacesOf(model),
						currentPath: state.currentPath,
						onHighlight: (id) => `highlight:${id}`,
						onToggleTheme: "theme",
						onLogOut: "log-out",
						onSupportChannel: "support",
						onKeyboardShortcuts: "shortcuts",
						onNamespace: () => "namespace",
						onNamespaceQuery: (value) => `query:${value}`,
					}),
					onDismiss: "dismiss-menu",
					onKeyDown: () => undefined,
					onMeasured: () => "measured",
				}),
		}),
	)
}

const Probe = Html.component({
	name: "FrameProbe",
	props: Schema.Struct({ state: Schema.String }),
	model: Schema.Struct({}),
	message: Schema.String,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		Option.match(
			Arr.findFirst(FRAME_STATES, (state) => state.name === h.props.state),
			{ onNone: () => h.text(""), onSome: (state) => effectUiView(h, state) },
		),
})

const noRequests = Layer.mergeAll(
	SwitchOrganization.toLayer(() => Effect.never),
	CreateOrganization.toLayer(() => Effect.never),
	ReadSupportChannel.toLayer(() => Effect.never),
	RetrySupportChannel.toLayer(() => Effect.never),
	InviteToSupportChannel.toLayer(() => Effect.never),
)

describe("shell frame parity", () => {
	Arr.forEach(FRAME_STATES, (state) => {
		it(`${state.name}: the Foldkit baseline`, async () => {
			await expect(await foldkit(state)).toMatchFileSnapshot(`__parity__/frame-${state.name}.html`)
		})
		it(`${state.name}: the Effect UI frame holds it`, async () => {
			await expect(await componentHtml(Probe, { state: state.name }, noRequests)).toMatchFileSnapshot(
				`__parity__/frame-${state.name}.html`,
			)
		})
	})
})

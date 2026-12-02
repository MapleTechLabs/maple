// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The shell as the native root draws it: the native frame and its layers, fed from the shell's
 * Model and the session, with the page body and its top bar actions as the root hands them.
 */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { MAPLE_REGION_LABELS } from "@maple/domain/organization-regions"
import { initialsFrom } from "@maple/ui/lib/initials"
import { Array as Arr, Option } from "effect"
import { AsyncData } from "foldkit"
import { getNoCardTrial } from "../../page/kit/billing/plan-gating"
import { hasMultipleRegions } from "../../platform/region"
import * as Shell from "../../shell"
import { iosPromptUser } from "../../shell/ios-app-prompt"
import { isMenuKey } from "../../shell/update"
import { isSameMenu } from "../../shell/menus"
import { Menu } from "../../shell/message"
import { onCallStatusOf } from "../../shell/oncall"
import { FLAGGED_HREFS } from "../../shell/palette/entries"
import { resolveSourceLink } from "../../shell/source-link"
import { shellNavGroups, surfacesOf } from "../../shell/view-nav"
import { pinnedNamespaceOf, userImageOf, userNameOf } from "../../shell/view-sidebar"
import { hidesTopbarConnect } from "../../shell/view-topbar"
import { OrgSwitcher, OrgSwitcherLayout } from "../kit/OrgSwitcher"
import { BillingBanners } from "../shell/BillingBanners"
import { CommandPalette } from "../shell/CommandPalette"
import { ConnectPanel } from "../shell/ConnectPanel"
import { MobileNavSheet, OpenMenuLayer, ShellFrame, type SidebarRegions } from "../shell/Frame"
import { IosAppPrompt } from "../shell/IosAppPrompt"
import { NavGroups } from "../shell/NavGroups"
import { OnboardingChecklist } from "../shell/OnboardingChecklist"
import { OnCallPill, type RailTip } from "../shell/OnCallPill"
import { PinnedDashboards } from "../shell/PinnedDashboards"
import { FilterSheetTrigger, RightSheetTrigger } from "../shell/RailTriggers"
import {
	SearchRow,
	SelfHostedOrgSwitcher,
	ShellSidebarFooter,
	ShellSidebarHeader,
} from "../shell/ShellAccount"
import { MenuContent } from "../shell/ShellMenus"
import { ShortcutsDialog } from "../shell/ShortcutsDialog"
import { SupportChannelDialog } from "../shell/SupportChannelDialog"
import { Topbar } from "../shell/Topbar"
import type { RootServices } from "./commands"
import { RootMessage, type RootModel } from "./model"

type H = Html.H<RootMessage>

const toShell = (message: Shell.Message) => RootMessage.GotShellMessage({ message })

const triggerOf = (shell: Shell.Model) => ({
	isOpen: (menu: Menu) => Option.exists(shell.openMenu, (open) => isSameMenu(open.menu, menu)),
	onToggle: (menu: Menu) => toShell(Shell.Message.ClickedMenuTrigger({ menu })),
})

/** The Clerk org switcher's row: the active org, its pin and region, with the namespace submenu. */
const ClerkOrgRow = (h: H, shell: Shell.Model, clerk: Shell.ShellClerk) => {
	const organization = Option.getOrNull(clerk.maybeOrganization)
	const pinned = Option.getOrNull(pinnedNamespaceOf(shell))
	return OrgSwitcher(h, {
		key: "shell-clerk-org-switcher",
		props: {
			id: "shell-clerk-org-switcher",
			memberships: clerk.memberships,
			activeOrgId: organization?.id ?? null,
			name: organization?.name ?? "Select Organization",
			layout: OrgSwitcherLayout.Sidebar({
				imageUrl: organization?.imageUrl ?? "",
				pinned,
				regionSuffix:
					organization !== null && hasMultipleRegions
						? ` · ${MAPLE_REGION_LABELS[organization.homeRegion].short}`
						: "",
			}),
			namespaceScope: {
				pinned,
				observed: AsyncData.getOrElse(shell.namespaces, (): ReadonlyArray<string> => []),
				isLoading: AsyncData.isIdle(shell.namespaces) || AsyncData.isLoading(shell.namespaces),
			},
		},
		onEmit: (event) =>
			event._tag === "PickedNamespace"
				? RootMessage.PickedNamespace({ maybeNamespace: Option.fromNullishOr(event.namespace) })
				: RootMessage.OpenedOrgMenu(),
	})
}

const isRailOf = (shell: Shell.Model) => !shell.isSidebarOpen && !shell.isMobile

/** The sidebar's header, nav and footer, for the desktop rail and the mobile sheet alike. */
export const sidebarRegions = (
	h: H,
	shell: Shell.Model,
	clerk: Shell.ShellClerk | null,
	currentPath: string,
	tip: RailTip,
): SidebarRegions<RootMessage, RootServices> => {
	const name = userNameOf(clerk)
	return {
		header: ShellSidebarHeader(
			h,
			clerk === null
				? SelfHostedOrgSwitcher(h, Option.getOrNull(pinnedNamespaceOf(shell)), triggerOf(shell))
				: ClerkOrgRow(h, shell, clerk),
			SearchRow(h, tip, toShell(Shell.Message.ClickedSearch())),
		),
		nav: [
			...NavGroups(h, {
				groups: shellNavGroups(clerk),
				currentPath,
				isSidebarOpen: shell.isSidebarOpen,
				isMobile: shell.isMobile,
				collapsedNavGroups: shell.collapsedNavGroups,
				surfaces: surfacesOf(shell),
				alertsInboxCount: shell.alertsInboxCount,
				tip,
				openSectionMenu: Option.match(shell.openMenu, {
					onNone: () => null,
					onSome: ({ menu }) => (menu._tag === "NavSection" ? menu.title : null),
				}),
				onToggleGroup: (groupId) => toShell(Shell.Message.ClickedNavGroup({ groupId })),
				onToggleSectionMenu: (title) =>
					toShell(Shell.Message.ClickedMenuTrigger({ menu: Menu.NavSection({ title }) })),
			}),
			...PinnedDashboards(h, {
				dashboards: Option.getOrNull(AsyncData.getData(shell.dashboards)),
				favorites: shell.dashboardFavorites,
				currentPath,
			}),
		],
		footer: ShellSidebarFooter(h, {
			currentPath,
			isOperator: Shell.shellAudience(clerk) === "operator",
			tip,
			trigger: triggerOf(shell),
			user: {
				name,
				initials: clerk === null ? "RT" : initialsFrom(name),
				imageUrl: userImageOf(clerk),
			},
			iosPrompt: IosAppPrompt(h, {
				userId: Option.getOrNull(iosPromptUser(shell, clerk)),
				isMobile: shell.isMobile,
				onDismiss: (userId) => toShell(Shell.Message.ClickedDismissIosPrompt({ userId })),
			}),
			onCall: Option.match(AsyncData.getData(shell.onCall), {
				onNone: () => [],
				onSome: (snapshot) =>
					OnCallPill(h, {
						status: onCallStatusOf(snapshot, shell.onCallNowMs),
						tip,
						isRail: isRailOf(shell),
					}),
			}),
		}),
	}
}

export interface ShellInputs {
	readonly model: RootModel
	readonly clerk: Shell.ShellClerk | null
	readonly currentPath: string
	readonly orgId: string
	/** The page body and its top bar actions, as the root draws them. */
	readonly page: View.Content<RootMessage, RootServices>
	readonly pageActions: View.Content<RootMessage, RootServices> | null
}

/** The frame around the page, then the shell's layers (mobile sheet, open menu, palette, shortcuts). */
export const ShellView = (h: H, inputs: ShellInputs) => {
	const { model, clerk, currentPath, orgId } = inputs
	const shell = model.shell
	const page = model.page
	const isOperator = Shell.shellAudience(clerk) === "operator"
	const sourceLink =
		page?.source === null || page?.source === undefined
			? null
			: resolveSourceLink(page.source, Option.getOrNull(AsyncData.getData(shell.sources)))
	const rails = page?.rails
	const railTriggers =
		!shell.isFilterCollapsed || rails === undefined
			? []
			: [
					...(rails.filters === null
						? []
						: [
								FilterSheetTrigger(
									h,
									rails.filters.label,
									toShell(Shell.Message.ClickedOpenFilters()),
								),
							]),
					...(rails.right
						? [RightSheetTrigger(h, toShell(Shell.Message.ClickedOpenContext()))]
						: []),
				]
	const pinned = Option.getOrNull(pinnedNamespaceOf(shell))
	const frame = ShellFrame<RootMessage, RootServices>(h, {
		isMobile: shell.isMobile,
		isSidebarOpen: shell.isSidebarOpen,
		isSidebarToggleInstant: shell.isSidebarToggleInstant,
		isMobileNavOpen: shell.isMobileNavOpen,
		sidebar: (tip) => sidebarRegions(h, shell, clerk, currentPath, tip),
		topbar: Topbar(h, {
			isSidebarOpen: shell.isSidebarOpen,
			onToggleSidebar: toShell(Shell.Message.ClickedSidebarTrigger()),
			breadcrumbs: page?.breadcrumbs ?? [],
			trial: clerk === null ? null : getNoCardTrial(clerk.customer, clerk.customerReadAtMs),
			sourceLink,
			checklist:
				clerk === null
					? null
					: OnboardingChecklist(h, {
							key: `checklist-${orgId}`,
							props: { orgId, path: currentPath },
						}),
			connect:
				hidesTopbarConnect(currentPath) || !isOperator
					? null
					: ConnectPanel(h, {
							open: model.isConnectOpen,
							orgId,
							pinnedNamespace: pinned,
							onOpenChange: (isOpen) => RootMessage.ChangedConnectOpen({ isOpen }),
						}),
			railTriggers,
			pageActions: inputs.pageActions,
		}),
		banners:
			clerk === null
				? []
				: BillingBanners(h, {
						customer: clerk.customer ?? null,
						isQuotaApproachingDismissed: shell.isQuotaApproachingDismissed,
						nowMs: clerk.customerReadAtMs,
						onDismissQuota: toShell(Shell.Message.ClickedDismissQuotaBanner()),
						onUpdatePaymentMethod: toShell(Shell.Message.ClickedUpdatePaymentMethod()),
					}),
		page: inputs.page,
		isAppOutdated: shell.isAppOutdated,
		onReload: toShell(Shell.Message.ClickedReload()),
		supportChannel:
			clerk === null
				? null
				: SupportChannelDialog(h, {
						key: "shell-support-channel",
						props: {
							orgId,
							open: model.isSupportChannelOpen,
							email: Option.getOrNull(
								Option.flatMapNullishOr(clerk.maybeUser, (user) => user.email),
							),
						},
						onEmit: () => RootMessage.ClosedSupportChannel(),
					}),
	})
	return [
		frame,
		shell.isMobile &&
			shell.isMobileNavOpen &&
			MobileNavSheet(h, {
				regions: sidebarRegions(h, shell, clerk, currentPath, (builder) => builder),
				onDismiss: toShell(Shell.Message.DismissedMobileNav()),
			}),
		Option.match(shell.openMenu, {
			onNone: () => null,
			onSome: ({ menu, maybePosition }) =>
				OpenMenuLayer(h, {
					menu,
					maybePosition,
					content: MenuContent(h, menu, {
						theme: shell.theme,
						user:
							clerk === null
								? null
								: {
										name: userNameOf(clerk),
										email: Option.getOrElse(
											Option.flatMapNullishOr(clerk.maybeUser, (user) => user.email),
											() => "",
										),
										imageUrl: userImageOf(clerk),
									},
						namespaces: {
							pinned: pinnedNamespaceOf(shell),
							observed: AsyncData.getOrElse(shell.namespaces, (): ReadonlyArray<string> => []),
							isLoading:
								AsyncData.isIdle(shell.namespaces) || AsyncData.isLoading(shell.namespaces),
							query: shell.namespaceQuery,
						},
						groups: shellNavGroups(clerk),
						surfaces: surfacesOf(shell),
						currentPath,
						onHighlight: (itemId) => toShell(Shell.Message.HoveredMenuItem({ itemId })),
						onToggleTheme: toShell(Shell.Message.ClickedThemeSwitch()),
						onLogOut: toShell(Shell.Message.ClickedLogOut()),
						onSupportChannel: toShell(Shell.Message.ClickedSupportChannel()),
						onKeyboardShortcuts: toShell(Shell.Message.ClickedKeyboardShortcuts()),
						onNamespace: (maybeNamespace) =>
							toShell(Shell.Message.ClickedNamespace({ maybeNamespace })),
						onNamespaceQuery: (value) => toShell(Shell.Message.ChangedNamespaceQuery({ value })),
					}),
					onDismiss: toShell(Shell.Message.DismissedMenu()),
					onKeyDown: (key) =>
						isMenuKey(key) ? toShell(Shell.Message.PressedMenuKey({ key })) : undefined,
					onMeasured: (position) => RootMessage.MeasuredMenuPopup({ position }),
				}),
		}),
		model.isPaletteOpen &&
			CommandPalette(h, {
				key: `palette-${orgId}`,
				props: {
					orgId,
					dashboards: Option.getOrElse(AsyncData.getData(shell.dashboards), () => []),
					favorites: shell.dashboardFavorites,
					theme: shell.theme,
					visibleFlagged: Arr.flatMap(shellNavGroups(clerk), (group) =>
						Arr.flatMap(group.items, (item) =>
							Arr.filter(
								[item.href, ...Arr.map(item.subItems ?? [], (sub) => sub.href)],
								(href) => FLAGGED_HREFS.has(href),
							),
						),
					),
					audience: Shell.shellAudience(clerk),
				},
				onEmit: (event) => {
					switch (event._tag) {
						case "Closed":
							return RootMessage.ChangedPaletteOpen({ isOpen: false })
						case "Navigated":
							return RootMessage.ClickedInternalLink({ href: event.href })
						case "RanAction":
							return toShell(
								event.action === "ToggleTheme"
									? Shell.Message.PressedThemeKey()
									: Shell.Message.PressedShortcutsKey(),
							)
					}
				},
			}),
		ShortcutsDialog(h, {
			open: model.isShortcutsOpen,
			platform: shell.platform,
			onClose: RootMessage.ClosedShortcuts(),
		}),
	]
}

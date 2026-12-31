/**
 * The shell as the native root draws it: the native frame and its layers, fed from the shell's
 * Model and the session, with the page body and its top bar actions as the root hands them.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { MAPLE_REGION_LABELS } from "@maple/domain/organization-regions"
import { initialsFrom } from "@maple/ui/lib/initials"
import { Array as Arr, Option } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { getNoCardTrial } from "../kit/billing/plan-gating"
import { hasMultipleRegions } from "../platform/region"
import { onCallStatusOf } from "./shell/oncall"
import { FLAGGED_HREFS } from "./shell/palette-entries"
import { resolveSourceLink } from "./shell/source-link"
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
import { isMenuKey, isSameMenu, Menu } from "../shell/menu"
import { MenuContent } from "../shell/ShellMenus"
import { ShortcutsDialog } from "../shell/ShortcutsDialog"
import { SupportChannelDialog } from "../shell/SupportChannelDialog"
import { Topbar } from "../shell/Topbar"
import type { RootServices } from "./commands"
import { RootMessage, type RootModel } from "./model"
import { ShellMessage } from "./shell/message"
import {
	hidesTopbarConnect,
	iosPromptUser,
	pinnedNamespaceOf,
	canManageBilling,
	type ShellClerk,
	shellAudience,
	shellNavGroups,
	showsOnCall,
	type ShellState,
	surfacesOf,
	userImageOf,
	userNameOf,
} from "./shell/state"

type H = Html.H<RootMessage>

const toShell = (message: ShellMessage) => RootMessage.GotShellMessage({ message })

const triggerOf = (shell: ShellState) => ({
	isOpen: (menu: Menu) => Option.exists(shell.openMenu, (open) => isSameMenu(open.menu, menu)),
	onToggle: (menu: Menu) => toShell(ShellMessage.ClickedMenuTrigger({ menu })),
})

/** The Clerk org switcher's row: the active org, its pin and region, with the namespace submenu. */
const ClerkOrgRow = (h: H, shell: ShellState, clerk: ShellClerk) => {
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
			toShell(
				event._tag === "PickedNamespace"
					? ShellMessage.ClickedNamespace({ maybeNamespace: Option.fromNullishOr(event.namespace) })
					: ShellMessage.OpenedOrgSwitcher(),
			),
	})
}

const isRailOf = (shell: ShellState) => !shell.isSidebarOpen && !shell.isMobile

/** The sidebar's header, nav and footer, for the desktop rail and the mobile sheet alike. */
export const sidebarRegions = (
	h: H,
	shell: ShellState,
	clerk: ShellClerk | null,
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
			SearchRow(h, tip, toShell(ShellMessage.ClickedSearch())),
		),
		nav: [
			...NavGroups(h, {
				groups: shellNavGroups(clerk, showsOnCall(shell, currentPath)),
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
				onToggleGroup: (groupId) => toShell(ShellMessage.ClickedNavGroup({ groupId })),
				onToggleSectionMenu: (title) =>
					toShell(ShellMessage.ClickedMenuTrigger({ menu: Menu.NavSection({ title }) })),
			}),
			...PinnedDashboards(h, {
				dashboards: Option.getOrNull(AsyncData.getData(shell.dashboards)),
				favorites: shell.dashboardFavorites,
				currentPath,
			}),
		],
		footer: ShellSidebarFooter(h, {
			currentPath,
			isOperator: shellAudience(clerk) === "operator",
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
				onDismiss: (userId) => toShell(ShellMessage.ClickedDismissIosPrompt({ userId })),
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
	readonly clerk: ShellClerk | null
	readonly currentPath: string
	readonly orgId: string
	/** As the page context has it, so the checklist and the page agree. */
	readonly hasSmartAlerts: boolean
	/** The page body and its top bar actions, as the root draws them. */
	readonly page: View.Content<RootMessage, RootServices>
	readonly pageActions: View.Content<RootMessage, RootServices> | null
}

/** The frame around the page, then the shell's layers (mobile sheet, open menu, palette, shortcuts). */
export const ShellView = (h: H, inputs: ShellInputs) => {
	const { model, clerk, currentPath, orgId } = inputs
	const shell = model.shell
	const page = model.page
	const isOperator = shellAudience(clerk) === "operator"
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
									toShell(ShellMessage.ClickedOpenFilters()),
								),
							]),
					...(rails.right
						? [RightSheetTrigger(h, toShell(ShellMessage.ClickedOpenContext()))]
						: []),
				]
	const pinned = Option.getOrNull(pinnedNamespaceOf(shell))
	const frame = ShellFrame<RootMessage, RootServices>(h, {
		isMobile: shell.isMobile,
		isSidebarOpen: shell.isSidebarOpen,
		isMobileNavOpen: shell.isMobileNavOpen,
		sidebar: (tip) => sidebarRegions(h, shell, clerk, currentPath, tip),
		topbar: Topbar(h, {
			isSidebarOpen: shell.isSidebarOpen,
			onToggleSidebar: toShell(ShellMessage.ClickedSidebarTrigger()),
			breadcrumbs: page?.breadcrumbs ?? [],
			trial: clerk === null ? null : getNoCardTrial(clerk.customer, clerk.customerReadAtMs),
			sourceLink,
			checklist:
				clerk === null
					? null
					: OnboardingChecklist(h, {
							key: `checklist-${orgId}`,
							props: {
								orgId,
								path: currentPath,
								hasSmartAlerts: inputs.hasSmartAlerts,
							},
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
						isTrialOfferDismissed: Arr.contains(shell.trialOfferDismissedOrgs, orgId),
						canManageBilling: canManageBilling(clerk),
						nowMs: clerk.customerReadAtMs,
						onDismissQuota: toShell(ShellMessage.ClickedDismissQuotaBanner()),
						onDismissTrialOffer: toShell(ShellMessage.ClickedDismissTrialOffer({ orgId })),
						onUpdatePaymentMethod: toShell(ShellMessage.ClickedUpdatePaymentMethod()),
					}),
		page: inputs.page,
		isAppOutdated: shell.isAppOutdated,
		onReload: toShell(ShellMessage.ClickedReload()),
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
				onDismiss: toShell(ShellMessage.DismissedMobileNav()),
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
						groups: shellNavGroups(clerk, showsOnCall(shell, currentPath)),
						surfaces: surfacesOf(shell),
						currentPath,
						onHighlight: (itemId) => toShell(ShellMessage.HoveredMenuItem({ itemId })),
						onToggleTheme: toShell(ShellMessage.ClickedThemeSwitch()),
						onLogOut: toShell(ShellMessage.ClickedLogOut()),
						onSupportChannel: toShell(ShellMessage.ClickedSupportChannel()),
						onKeyboardShortcuts: toShell(ShellMessage.ClickedKeyboardShortcuts()),
						onNamespace: (maybeNamespace) =>
							toShell(ShellMessage.ClickedNamespace({ maybeNamespace })),
						onNamespaceQuery: (value) => toShell(ShellMessage.ChangedNamespaceQuery({ value })),
					}),
					onDismiss: toShell(ShellMessage.DismissedMenu()),
					onKeyDown: (key) =>
						isMenuKey(key) ? toShell(ShellMessage.PressedMenuKey({ key })) : undefined,
					onMeasured: (position) => toShell(ShellMessage.MeasuredMenuPopup({ position })),
				}),
		}),
		model.isPaletteOpen &&
			CommandPalette(h, {
				key: `palette-${orgId}`,
				props: {
					orgId,
					dashboards: Option.getOrElse(AsyncData.getData(shell.dashboards), () => []),
					dashboardsUnread: AsyncData.isFailure(shell.dashboards)
						? "failed"
						: AsyncData.isLoading(shell.dashboards)
							? "loading"
							: undefined,
					favorites: shell.dashboardFavorites,
					theme: shell.theme,
					visibleFlagged: Arr.flatMap(shellNavGroups(clerk), (group) =>
						Arr.flatMap(group.items, (item) =>
							Arr.filter(
								[
									item.href,
									...Arr.flatMap(item.subItems ?? [], (sub) => [
										sub.href,
										...Arr.map(sub.views ?? [], (view) => view.href),
									]),
								],
								(href) => FLAGGED_HREFS.has(href),
							),
						),
					),
					audience: shellAudience(clerk),
					lastApiTrace: shell.lastApiTrace,
				},
				onEmit: (event) => {
					switch (event._tag) {
						case "Closed":
							return RootMessage.ChangedPaletteOpen({ isOpen: false })
						case "Navigated":
							return RootMessage.PickedPaletteLink({ href: event.href })
						case "RanAction":
							return toShell(
								event.action === "ToggleTheme"
									? ShellMessage.PressedThemeKey()
									: ShellMessage.PressedShortcutsKey(),
							)
					}
				},
			}),
		ShortcutsDialog(h, {
			open: model.isShortcutsOpen,
			platform: shell.platform,
			onClose: RootMessage.ClosedShortcuts(),
		}),
		ConfirmDialog(h, {
			id: "leave-unsaved-edits",
			open: model.heldUrl !== null,
			onClose: RootMessage.StayedOnPage(),
			title: "Unsaved changes",
			description: model.page?.leavePrompt ?? undefined,
			cancelLabel: "Stay",
			confirmLabel: "Discard changes",
			onConfirm: RootMessage.ConfirmedLeavePage(),
		}),
	]
}

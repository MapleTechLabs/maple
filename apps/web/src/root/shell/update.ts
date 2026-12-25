/**
 * The shell's `update` (pure): the sidebar, menus, rails, theme and pins, and the answers of its
 * reads. The root opens its own dialogs (palette, shortcuts, Support channel) before a message
 * reaches here, and acts on the step's `out`.
 */
import * as AsyncData from "@maple/views/data/async-data"
import { Array as Arr, Option, Record as Rec, Struct } from "effect"
import { isClerkAuthEnabled } from "../../platform/auth-mode"
import { isMenuDismissKey, isSameMenu, type Menu, popupIdOf, triggerIdOf } from "../../shell/menu"
import { integrationsAnswered, NO_INTEGRATIONS_CONNECTED } from "../../data/infra-surfaces"
import {
	checkDeployedCommit,
	focusElement,
	focusShortcutSearch,
	focusSiblingMenuItem,
	logOut,
	openCustomerPortal,
	pressSaveBar,
	reloadPage,
} from "./effects"
import { type ShellMessage, ShellOut } from "./message"
import {
	forOrg,
	onCallAnswered,
	onCallChanged,
	onCallFailed,
	onCallWoke,
	readNamespaces,
	readMigrationStatus,
	readOnCall,
	requestInfraSurfaces,
	requestSidebarData,
	requestSources,
	type ShellStep,
	stayShell,
	surfacesAnswered,
	work,
	write,
} from "./reads"
import { DashboardsData, InfraPresenceData, NamespacesData, type ShellState, SourcesData } from "./state"
import {
	dismissQuotaBanner,
	saveCollapsedNavGroups,
	saveIosPromptDismissed,
	saveTrialOfferDismissed,
	saveNamespace,
	saveSidebarState,
	saveTheme,
	type Theme,
} from "./storage"
import { BUILT_COMMIT } from "./version"

/** A refresh that fails keeps the last answer; only a first read lays out every surface. */
const failedPresence = ({ infraPresence }: ShellState) =>
	AsyncData.isRefreshing(infraPresence)
		? InfraPresenceData.Success({ data: infraPresence.data })
		: InfraPresenceData.Failure({ error: "Failed" })

const closeMenu = (model: ShellState): ShellState =>
	Option.isNone(model.openMenu) ? model : { ...model, openMenu: Option.none() }

const openMenuOf = (model: ShellState): Option.Option<Menu> => Option.map(model.openMenu, ({ menu }) => menu)

/** Navigation closes every menu and the mobile sheet; a new page starts its rail sheets closed. */
export const routeChanged =
	(isSamePage: boolean) =>
	(model: ShellState): ShellState => ({
		...closeMenu(model),
		isMobileNavOpen: false,
		openRail: isSamePage ? model.openRail : null,
	})

const toggleSidebar = (model: ShellState): ShellStep =>
	model.isMobile
		? model.isMobileNavOpen
			? stayShell({ ...model, isMobileNavOpen: false })
			: requestSidebarData({ ...model, isMobileNavOpen: true })
		: stayShell({ ...model, isSidebarOpen: !model.isSidebarOpen }, [
				write("SaveSidebarState", saveSidebarState(!model.isSidebarOpen)),
			])

const clickedMenuTrigger = (model: ShellState, menu: Menu): ShellStep => {
	if (Option.exists(openMenuOf(model), (open) => isSameMenu(open, menu))) return stayShell(closeMenu(model))
	const opened: ShellState = {
		...model,
		openMenu: Option.some({ menu, maybePosition: Option.none() }),
		namespaceQuery: "",
	}
	return menu._tag === "Org" ? readNamespaces(opened) : stayShell(opened)
}

/** Escape closes and refocuses the trigger, arrows walk the items (Base UI `Menu`). */
const pressedMenuKey = (model: ShellState, key: string): ShellStep =>
	Option.match(openMenuOf(model), {
		onNone: () => stayShell(model),
		onSome: (menu) => {
			if (isMenuDismissKey(key))
				return stayShell(closeMenu(model), [work("FocusElement", focusElement(triggerIdOf(menu)))])
			if (key === "ArrowDown" || key === "ArrowUp")
				return stayShell(model, [
					work(
						"FocusSiblingMenuItem",
						focusSiblingMenuItem(popupIdOf(menu), key === "ArrowDown" ? 1 : -1),
					),
				])
			return stayShell(model)
		},
	})

const clickedNamespace = (model: ShellState, maybeNamespace: Option.Option<string>): ShellStep =>
	Option.match(model.maybeOrgId, {
		onNone: () => stayShell(closeMenu(model)),
		onSome: (orgId) =>
			stayShell(
				{
					...closeMenu(model),
					pinnedNamespaces: Option.match(maybeNamespace, {
						onNone: () => Rec.remove(model.pinnedNamespaces, orgId),
						onSome: (namespace) => Rec.set(model.pinnedNamespaces, orgId, namespace),
					}),
				},
				[write("SaveNamespace", saveNamespace(orgId, maybeNamespace))],
			),
	})

const setTheme = (model: ShellState, theme: Theme): ShellStep =>
	stayShell({ ...model, theme }, [write("SaveTheme", saveTheme(theme))])

const toggleNavGroup = (model: ShellState, groupId: string): ShellStep => {
	const groups = Arr.contains(model.collapsedNavGroups, groupId)
		? Arr.filter(model.collapsedNavGroups, (id) => id !== groupId)
		: [...model.collapsedNavGroups, groupId]
	return stayShell({ ...model, collapsedNavGroups: groups }, [
		write("SaveCollapsedNavGroups", saveCollapsedNavGroups(groups)),
	])
}

const flip = (theme: Theme): Theme => (theme === "dark" ? "light" : "dark")

const fold = (model: ShellState, message: ShellMessage): ShellStep => {
	switch (message._tag) {
		case "ClickedSidebarTrigger":
		case "PressedSidebarShortcut":
			return toggleSidebar(model)
		case "RequestedInfraSurfaces":
			return requestInfraSurfaces(model, message.isRefresh)
		case "RequestedSources":
			return requestSources(model, message.isRefresh)
		case "ChangedViewport": {
			const changed: ShellState = {
				...closeMenu(model),
				isMobile: message.isMobile,
				isMobileNavOpen: false,
			}
			return message.isMobile ? stayShell(changed) : requestSidebarData(changed)
		}
		case "DismissedMobileNav":
			return stayShell({ ...model, isMobileNavOpen: false })
		// Crossing `lg` swaps a sheet for the inline rail; it comes back closed.
		case "ChangedFilterViewport":
			return stayShell({ ...model, isFilterCollapsed: message.isCollapsed, openRail: null })
		case "ChangedSmallViewport":
			return stayShell({ ...model, isBelowSm: message.isBelowSm })
		case "ClickedOpenFilters":
			return stayShell({ ...model, openRail: "filters" })
		case "ClickedOpenContext":
			return stayShell({ ...model, openRail: "right" })
		case "ClosedRailSheets":
			return stayShell({ ...model, openRail: null })
		case "ClickedMenuTrigger":
			return clickedMenuTrigger(model, message.menu)
		case "DismissedMenu":
			return stayShell(closeMenu(model))
		case "MeasuredMenuPopup":
			return stayShell({
				...model,
				openMenu: Option.map(model.openMenu, (open) => ({
					menu: open.menu,
					maybePosition: Option.some(message.position),
				})),
			})
		case "PressedMenuKey":
			return pressedMenuKey(model, message.key)
		case "HoveredMenuItem":
			return stayShell(model, [work("FocusElement", focusElement(message.itemId))])
		case "ClickedThemeSwitch":
		case "PressedThemeKey":
			return setTheme(model, flip(model.theme))
		case "ClickedNamespace":
			return clickedNamespace(model, message.maybeNamespace)
		case "ChangedNamespaceQuery":
			return stayShell({ ...model, namespaceQuery: message.value })
		case "OpenedOrgSwitcher":
			return readNamespaces(model)
		// Clerk signs out through the root; self-hosted clears its token.
		case "ClickedLogOut":
			return isClerkAuthEnabled
				? stayShell(closeMenu(model), [], ShellOut.RequestedSignOut())
				: stayShell(closeMenu(model), [work("LogOut", logOut)])
		case "CheckVersion":
			return stayShell(model, [work("CheckDeployedCommit", checkDeployedCommit)])
		case "CheckedDeployedCommit":
			return Option.exists(message.maybeCommit, (commit) => commit !== BUILT_COMMIT) &&
				!model.isAppOutdated
				? stayShell({ ...model, isAppOutdated: true })
				: stayShell(model)
		case "ClickedReload":
			return stayShell(model, [work("ReloadPage", reloadPage)])
		// Org-stamped answers: one for an org the shell has left is dropped. A failed probe lays
		// out every surface; a failed status counts as not connected.
		case "SucceededLoadInfraSurfaces":
			return surfacesAnswered(model, message.orgId, (current) => ({
				...current,
				infraPresence: Option.match(message.maybeSurfaces, {
					onNone: () => failedPresence(current),
					onSome: (surfaces) => InfraPresenceData.Success({ data: surfaces }),
				}),
				integrations: message.integrations,
				isInfraConfirmed: message.isComplete,
			}))
		case "FailedLoadInfraSurfaces":
			return surfacesAnswered(model, message.orgId, (current) => ({
				...current,
				infraPresence: failedPresence(current),
				// Statuses an earlier read answered stand, whatever became of the probe beside them.
				integrations: integrationsAnswered(current.integrations)
					? current.integrations
					: NO_INTEGRATIONS_CONNECTED,
				isInfraConfirmed: false,
			}))
		case "SucceededLoadSources":
			return forOrg(model, message.orgId, (current) => ({
				...current,
				sources: SourcesData.Success({ data: message.sources }),
			}))
		case "FailedLoadSources":
			return forOrg(model, message.orgId, (current) => ({
				...current,
				sources: SourcesData.Failure({ error: "Failed" }),
			}))
		case "UpdatedAlertsInboxCount":
			return forOrg(model, message.orgId, (current) => ({
				...current,
				alertsInboxCount: message.count,
			}))
		case "CheckMigration":
			return readMigrationStatus(model)
		case "UpdatedMigrationStatus":
			return forOrg(model, message.orgId, (current) => ({
				...current,
				migrationStatus: message.status,
			}))
		case "SucceededLoadDashboards":
			return forOrg(model, message.orgId, (current) => ({
				...current,
				dashboards: DashboardsData.Success({ data: message.dashboards }),
			}))
		case "FailedLoadDashboards":
			return forOrg(model, message.orgId, (current) => ({
				...current,
				dashboards: DashboardsData.Failure({ error: "Failed" }),
			}))
		case "ChangedDashboardFavorites":
			return stayShell({ ...model, dashboardFavorites: message.favorites })
		case "SucceededLoadOnCall":
			return onCallAnswered(model, message)
		case "FailedLoadOnCall":
			return onCallFailed(model, message.orgId, message.failedAtMs)
		case "ElapsedOnCallTimer":
			return readOnCall({ ...model, onCallNowMs: message.nowMs })
		case "WokeOnCall":
			return onCallWoke(model, message.nowMs)
		case "ChangedOnCallSchedules":
			return onCallChanged(model)
		case "ClickedNavGroup":
			return toggleNavGroup(model, message.groupId)
		case "SucceededLoadNamespaces":
			return forOrg(model, message.orgId, (current) => ({
				...current,
				namespaces: NamespacesData.Success({ data: message.namespaces }),
			}))
		case "FailedLoadNamespaces":
			return forOrg(model, message.orgId, (current) => ({
				...current,
				namespaces: NamespacesData.Failure({ error: "Failed" }),
			}))
		case "ClickedUpdatePaymentMethod":
			return stayShell(model, [work("OpenCustomerPortal", openCustomerPortal)])
		case "CompletedOpenCustomerPortal":
			return stayShell(model, [], ShellOut.RequestedCustomerRefresh())
		case "FailedOpenCustomerPortal":
			return stayShell(model, [], ShellOut.RequestedErrorToast({ title: message.message }))
		case "ClickedDismissQuotaBanner":
			return stayShell({ ...model, isQuotaApproachingDismissed: true }, [
				write("DismissQuotaBanner", dismissQuotaBanner),
			])
		case "ClickedDismissTrialOffer":
			return stayShell(
				{
					...model,
					trialOfferDismissedOrgs: Arr.dedupe(
						Arr.append(model.trialOfferDismissedOrgs, message.orgId),
					),
				},
				[write("SaveTrialOfferDismissed", saveTrialOfferDismissed(message.orgId))],
			)
		case "ClickedDismissIosPrompt":
			return stayShell(
				{
					...model,
					iosPromptDismissedUsers: Arr.dedupe(
						Arr.append(model.iosPromptDismissedUsers, message.userId),
					),
				},
				[write("SaveIosPromptDismissed", saveIosPromptDismissed(message.userId))],
			)
		case "PressedFocusSearchKey":
			return stayShell(model, [work("FocusShortcutSearch", focusShortcutSearch)])
		case "PressedSaveShortcut":
			return stayShell(model, [work("PressSaveBar", pressSaveBar)])
		// The root opens these dialogs; each closes the open menu here.
		case "ClickedSearch":
		case "PressedPaletteShortcut":
		case "PressedShortcutsKey":
		case "ClickedKeyboardShortcuts":
		case "ClickedSupportChannel":
			return stayShell(closeMenu(model))
		case "ChangedLastApiTrace":
			return forOrg(model, message.orgId, (current) => ({
				...current,
				lastApiTrace: message.trace,
			}))
		case "Completed":
			return stayShell(model)
	}
}

/** A step that changed no field hands back the old state, so nothing re-renders for it. */
export const updateShell = (model: ShellState, message: ShellMessage): ShellStep => {
	const step = fold(model, message)
	const next = step.model
	return next !== model && Arr.every(Struct.keys(model), (key) => model[key] === next[key])
		? { ...step, model }
		: step
}

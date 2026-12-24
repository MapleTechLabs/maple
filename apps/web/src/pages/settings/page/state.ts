/** What `/settings` derives from the session and the customer: visibility, the active tab and its notes. */
import type { BillingCustomer } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { AsyncResult } from "effect/reactivity"
import { hasBringYourOwnCloudAddOn } from "../../../kit/billing/plan-gating"
import {
	resolveActiveSettingsTab,
	type SettingsTab,
	settingsTabLabels,
	type Visibility,
	visibleSections,
	visibleTabs,
} from "./nav"
import type { SettingsSession } from "../../../queries/settings-session"

export type SettingsReads = Readonly<{
	/** Clerk mode: the session decides what the viewer sees. */
	requiresSession: boolean
	requestedTab: SettingsTab | undefined
	session: AsyncResult.AsyncResult<SettingsSession, LoadFailure>
	customer: AsyncResult.AsyncResult<BillingCustomer, LoadFailure>
}>

/** Not answered yet: a first read in flight (a refetch keeps its last answer). */
const isPending = <A, E>(result: AsyncResult.AsyncResult<A, E>) => AsyncResult.isInitial(result)

/** The session's permissions: every one off Clerk, none until (or unless) the session answers. */
export const grantsOf = (reads: SettingsReads): ReadonlyArray<Policy.Permission> =>
	!reads.requiresSession
		? Policy.allPermissions
		: AsyncResult.isSuccess(reads.session)
			? reads.session.value.grants
			: []

export const visibilityOf = (reads: SettingsReads): Visibility => {
	const grants = grantsOf(reads)
	const canManageWarehouse = Policy.can(grants, "warehouse:manage")
	const hasByoc = AsyncResult.isSuccess(reads.customer) && hasBringYourOwnCloudAddOn(reads.customer.value)
	return {
		isClerk: reads.requiresSession,
		grants,
		canAccessDataPlatform: canManageWarehouse && hasByoc,
		hasDataSources: AsyncResult.isSuccess(reads.session) && reads.session.value.hasDataSources,
		hasMigrations: AsyncResult.isSuccess(reads.session) && reads.session.value.hasMigrations,
		isDataPlatformLocked:
			reads.requiresSession && canManageWarehouse && AsyncResult.isSuccess(reads.customer) && !hasByoc,
	}
}

/** The session read answered, so the viewer's role is known: only then do tabs say what it lacks. */
export const isKnownMember = (reads: SettingsReads): boolean =>
	reads.requiresSession && AsyncResult.isSuccess(reads.session)

export const isRoleUnknown = (reads: SettingsReads): boolean =>
	reads.requiresSession && AsyncResult.isFailure(reads.session)

export const isCustomerUnknown = (reads: SettingsReads): boolean =>
	reads.requiresSession && AsyncResult.isFailure(reads.customer)

/** The skeleton: the session (Clerk), or the customer while a deep link waits on the gated tab. */
export const isSettingsLoading = (reads: SettingsReads): boolean =>
	reads.requiresSession &&
	(isPending(reads.session) || (reads.requestedTab === "data-platform" && isPending(reads.customer)))

export const activeTabOf = (reads: SettingsReads): SettingsTab =>
	resolveActiveSettingsTab(reads.requestedTab, visibleTabs(visibleSections(visibilityOf(reads))))

export const isEmpty = (reads: SettingsReads): boolean =>
	!isSettingsLoading(reads) && visibleTabs(visibleSections(visibilityOf(reads))).length === 0

/** A `?tab=` the viewer cannot open (role or plan), once the nav can tell: the page drops it from the URL. */
export const deniedRequestOf = (reads: SettingsReads): SettingsTab | null =>
	isSettingsLoading(reads) || reads.requestedTab === undefined || reads.requestedTab === activeTabOf(reads)
		? null
		: reads.requestedTab

/** Why a `?tab=` deep link shows another tab: the viewer cannot open the one it names. */
const gatedTabReason = (reads: SettingsReads, tab: SettingsTab): string => {
	const label = settingsTabLabels[tab]
	const visibility = visibilityOf(reads)
	if (!visibility.isClerk) return `${label} isn't available on this deployment.`
	if (tab === "data-platform" && Policy.can(visibility.grants, "warehouse:manage"))
		return isCustomerUnknown(reads)
			? `Couldn't confirm your plan, so ${label} isn't available right now. Reload the page to try again.`
			: `${label} needs the Bring your own cloud add-on.`
	if (tab === "migrations") return `${label} isn't available for this organization yet.`
	return `Your role can't view ${label}.`
}

/** Tabs whose controls depend on the viewer's role; the others read the same for everyone. */
const ROLE_GATED_TABS: ReadonlySet<SettingsTab> = new Set([
	"general",
	"members",
	"roles",
	"billing",
	"keys",
	"automation",
	"retention",
	"sso",
])

/** The session read failed: admin tabs and controls stay hidden, and the page says so where it matters. */
const roleUnknownReason = (reads: SettingsReads, deniedTab: SettingsTab | null): string | null => {
	const active = activeTabOf(reads)
	if (deniedTab !== null && deniedTab !== active)
		return `Couldn't confirm your role, so ${settingsTabLabels[deniedTab]} is hidden and editing is off. Reload the page to try again.`
	if (!ROLE_GATED_TABS.has(active)) return null
	// The members table still lists everyone's role, so this names permissions, not the role.
	return active === "members"
		? "Couldn't confirm your permissions, so editing is off. Reload the page to try again."
		: "Couldn't confirm your role, so editing is off. Reload the page to try again."
}

export type PageNote = Readonly<{ reason: string; linksToPlans: boolean }>

/** The note atop the tab: a denied deep link, or a role the session could not confirm. */
export const pageNoteOf = (reads: SettingsReads, deniedTab: SettingsTab | null): PageNote | null => {
	const roleUnknown = isRoleUnknown(reads)
	const reason = roleUnknown
		? roleUnknownReason(reads, deniedTab)
		: deniedTab === null || deniedTab === activeTabOf(reads)
			? null
			: gatedTabReason(reads, deniedTab)
	// The add-on gate is the one a viewer can lift themselves, so it links to the plans.
	const linksToPlans =
		!roleUnknown &&
		!isCustomerUnknown(reads) &&
		deniedTab === "data-platform" &&
		Policy.can(visibilityOf(reads).grants, "warehouse:manage")
	return reason === null ? null : { reason, linksToPlans }
}

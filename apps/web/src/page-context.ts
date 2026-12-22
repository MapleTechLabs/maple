/**
 * What a page gets from the root (the page context, the media flags, the open rail) and what it
 * asks of it (`PageRequest`: navigation, toasts, pins, the shell's reads).
 */
import { UiSchema } from "effect/ui"
import type { OrgId } from "@maple/domain"
import type { AiCardGate } from "@maple/domain/billing"
import { DashboardWidgetSchema, type InfraSurfaceLiteral } from "@maple/domain/http"
import { DashboardSectionSchema } from "@maple/widgets/dashboard"
import { ToastType } from "@maple/views/kit/toast.helpers"
import { Schema } from "effect"
import type { IntegrationFlags } from "./data/infra-surfaces"
import type { ProfilesAccess } from "./kit/billing/plan-gating"
import type { NavAudience, NavSurface } from "./root/shell/nav"

/** Root-owned state every page reads; never copied into a page Model. */
export interface PageContext {
	readonly orgId: OrgId
	/** The org-global namespace pin, applied to queries before keying. */
	readonly pinnedNamespace: string | null
	readonly timeZone: string
	/** The infra surfaces as the shell reads them; absent off the shell (a public page). */
	readonly infra?: ShellInfraSurfaces
	/** Who the shell is drawn for, from the same Clerk role; absent means an operator. */
	readonly audience?: NavAudience
	/** The org is in the `securityPosture` rollout: All findings, due dates, tickets, repository scans, Compliance. */
	readonly hasSecurityPosture?: boolean
	/** The org is in the `securityAudit` rollout: code audits; absent means it is not. */
	readonly hasSecurityAudit?: boolean
	/** The org is in the `llmEvals` rollout, so Agent sessions shows its Evals tab and session scores; absent means it is not. */
	readonly hasLlmEvals?: boolean
	/** The org is in the `alertFlows` rollout: multi-step alert flows; absent means it is not. */
	readonly hasAlertFlows?: boolean
	/** Maple AI Alerts runs for the org (a paid plan) and the viewer can read it; always on self-hosted. */
	readonly hasSmartAlerts?: boolean
	/** Maple AI waits on billing (`getAiCardGate`): its entry points ask for a card; absent means it runs. */
	readonly aiCardGate?: AiCardGate
	/** Whether ingest takes the org's profiles (`getProfilesAccess`); absent means unknown. */
	readonly profilesAccess?: ProfilesAccess
}

/** The sidebar's last-hour presence probe (`null` until it answers) and the integration statuses. */
export interface ShellInfraSurfaces {
	readonly presence: ReadonlyArray<InfraSurfaceLiteral> | null
	/** The probe failed: `presence` stays `null` for good, so readers stop waiting on it. */
	readonly isPresenceFailed: boolean
	/** The last read answered in full; `false` when a lookup or a refresh failed, whatever still stands. */
	readonly isConfirmed: boolean
	readonly integrations: IntegrationFlags
	/** The org's surfaces as of its last visit, until the live answer is complete. */
	readonly remembered: ReadonlyArray<NavSurface> | undefined
}

/**
 * A toast action the root runs itself, so it outlives the page that raised it: a reconnect, or
 * a dashboard's Undo (the user may have left the board inside the toast's 6 s).
 */
export const RootToastAction = Schema.Union([
	Schema.TaggedStruct("ReconnectOrgCollections", {}),
	Schema.TaggedStruct("RestoreDashboardWidgets", {
		orgId: Schema.String,
		dashboardId: Schema.String,
		widgets: Schema.Array(DashboardWidgetSchema),
		/** The group they were deleted with, and where it stood. */
		section: Schema.optionalKey(Schema.Struct({ group: DashboardSectionSchema, index: Schema.Number })),
	}),
])
export type RootToastAction = typeof RootToastAction.Type

/** A toast raised with a navigation or refresh; no timeout means the toast's default, no `rootAction` no button. */
export const NavigationToast = Schema.Struct({
	type: ToastType,
	title: Schema.String,
	description: Schema.String,
	timeoutMs: Schema.optionalKey(Schema.NullOr(Schema.Number)),
	rootAction: Schema.optionalKey(Schema.Struct({ label: Schema.String, action: RootToastAction })),
})

/** What a page asks of the root; the root owns the URL, the shell and the toasts. */
export const PageRequest = UiSchema.TaggedEnum({
	/** The root pushes (or replaces) the URL, which re-enters the route. */
	RequestedNavigation: {
		url: Schema.String,
		isReplace: Schema.Boolean,
		/** A toast raised with the navigation. */
		toast: Schema.optionalKey(NavigationToast),
		/** A second toast after the first (a Perses import's "Imported with N warnings"). */
		followUpToast: Schema.optionalKey(NavigationToast),
		/** A confirmed checkout's URL cleanup: the root re-reads the app's customer too. */
		refreshesCustomer: Schema.optionalKey(Schema.Boolean),
	},
	/** The org-global namespace pin (the shell's org menu owns it): set, or cleared with `None`. */
	RequestedNamespacePin: { maybeNamespace: Schema.Option(Schema.String) },
	/**
	 * The sidebar's presence probe and integration statuses. The shell owns those reads; below `md`
	 * its sidebar is unmounted, so the page is what asks for them. A page's reload asks again.
	 */
	RequestedInfraSurfaces: { isRefresh: Schema.Boolean },
	/**
	 * A native page's rail sheet asked to close (its close button, Escape, the backdrop): the shell
	 * holds which rail sheet is open, as it does for the sheets it draws itself.
	 */
	RequestedRailSheetClose: {},
	/** Recreate the org's synced collections. */
	RequestedReconnectOrgCollections: {},
	/** A billing change in a page: the root re-reads the app's customer (plan gate, quota banners). */
	RequestedCustomerRefresh: { toast: Schema.optionalKey(NavigationToast) },
	/**
	 * The root shows it. `action` is the page's own Message for the action button; the root sends
	 * it back to the page that is open when it is clicked.
	 */
	RequestedToast: {
		...NavigationToast.fields,
		/** Wins over `rootAction` when both are set. */
		action: Schema.optionalKey(
			Schema.NullOr(Schema.Struct({ label: Schema.String, message: Schema.Unknown })),
		),
	},
})
export type PageRequest = typeof PageRequest.Type

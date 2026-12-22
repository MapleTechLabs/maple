/**
 * What every native page gets beside its route props: the root's whole `PageContext` and the
 * media flags, as one Schema the island keeps current through `setProps`. Absent context fields
 * arrive with their defaults, so a page reads plain values.
 */
import { OrgId } from "@maple/domain"
import { InfraSurfaceLiteral } from "@maple/domain/http"
import { Option, Schema } from "effect"
import { INTEGRATION_IDS } from "./data/infra-surfaces"
import { PROFILES_ACCESS, type ProfilesAccess } from "./kit/billing/plan-gating"
import { isClerkAuthEnabled } from "./platform/auth-mode"
import type { PageContext } from "./page-context"
import { NavAudience, NavSurface } from "./root/shell/nav"
import { Platform } from "./root/shell/shortcuts"

/** The shell's infra surfaces (`ShellInfraSurfaces`), `remembered` as `null` when there is none. */
export const NativeInfraSurfaces = Schema.Struct({
	presence: Schema.NullOr(Schema.Array(InfraSurfaceLiteral)),
	isPresenceFailed: Schema.Boolean,
	isConfirmed: Schema.Boolean,
	integrations: Schema.Record(Schema.Literals(INTEGRATION_IDS), Schema.NullOr(Schema.Boolean)),
	remembered: Schema.NullOr(Schema.Array(NavSurface)),
})
export type NativeInfraSurfaces = typeof NativeInfraSurfaces.Type

/** `PageContext` with its defaults applied: no infra off the shell, an operator, no rollouts, no AI gate. */
export const NativePageContext = Schema.Struct({
	overviewViewer: Schema.optionalKey(
		Schema.Struct({
			userId: Schema.String,
			deployments: Schema.Boolean,
			telemetry: Schema.Boolean,
			budgets: Schema.Boolean,
			reviews: Schema.Boolean,
		}),
	),
	orgId: OrgId,
	pinnedNamespace: Schema.NullOr(Schema.String),
	timeZone: Schema.String,
	infra: Schema.NullOr(NativeInfraSurfaces),
	audience: NavAudience,
	hasLlmEvals: Schema.Boolean,
	/** The org is in the `securityPosture` rollout (All findings, Compliance, repository scans). */
	hasSecurityPosture: Schema.Boolean,
	/** The org is in the `securityAudit` rollout (code audits); the API refuses its reads otherwise. */
	hasSecurityAudit: Schema.Boolean,
	/** The org is in the `alertFlows` rollout: rule pages show the flow that routes a rule. */
	hasAlertFlows: Schema.Boolean,
	/** Maple AI Alerts runs for the org (a paid plan) and the viewer can read it; always on self-hosted. */
	hasSmartAlerts: Schema.optionalKey(Schema.Boolean),
	/** The viewer can read what Maple AI Alerts already found, which outlives the plan. */
	canReadSmartAlerts: Schema.optionalKey(Schema.Boolean),
	canReadDeployments: Schema.optionalKey(Schema.Boolean),
	/** The viewer may change the plan or add a card (`billing:manage`). */
	canManageBilling: Schema.optionalKey(Schema.Boolean),
	aiCardGate: Schema.NullOr(Schema.Literals(["trial", "no_plan"])),
	/** Whether ingest takes the org's profiles: the Profiles tab's empty state says which case applies. */
	profilesAccess: Schema.Literals(PROFILES_ACCESS),
	/** Permissions come from the session (Clerk); self-hosted mode has none and holds every permission. */
	requiresSession: Schema.Boolean,
	/** The host OS platform read at shell boot, for keyboard shortcut hints. */
	platform: Schema.optionalKey(Platform),
})
export type NativePageContext = typeof NativePageContext.Type

/** The viewport breakpoints a few layouts branch on, as `PageViewInputs` carries them. */
export const MediaFlags = Schema.Struct({
	/** Below `md` (768px). */
	isMobile: Schema.Boolean,
	/** Below `sm` (640px). */
	isBelowSm: Schema.Boolean,
	/** Below `lg` (1024px). */
	isBelowLg: Schema.Boolean,
})
export type MediaFlags = typeof MediaFlags.Type

/** A page rail drawn as a sheet below `lg` (`PageViewInputs.openRail`). */
export const RailSheetSide = Schema.Literals(["filters", "right"])

/**
 * A native page's props Schema: its own route fields, plus `context`, `media` and `openRail` (the
 * rail sheet the shell holds open below `lg`; absent when none is). Pass the result to
 * `Html.component({ props })` and to `defineNativePage({ propsSchema })`.
 */
export const nativePageProps = <const Fields extends Schema.Struct.Fields>(fields: Fields) =>
	Schema.Struct({
		...fields,
		context: NativePageContext,
		media: MediaFlags,
		openRail: Schema.optionalKey(RailSheetSide),
	})

/** The fields every native page's props carry beside its own. */
export interface NativePageEnvelope {
	readonly context: NativePageContext
	readonly media: MediaFlags
	readonly openRail?: typeof RailSheetSide.Type
}

export const toNativeContext = (context: PageContext): NativePageContext => ({
	orgId: context.orgId,
	pinnedNamespace: context.pinnedNamespace,
	timeZone: context.timeZone,
	infra:
		context.infra === undefined
			? null
			: {
					presence: context.infra.presence,
					isPresenceFailed: context.infra.isPresenceFailed,
					isConfirmed: context.infra.isConfirmed,
					integrations: context.infra.integrations,
					remembered: context.infra.remembered ?? null,
				},
	audience: context.audience ?? "operator",
	hasLlmEvals: context.hasLlmEvals ?? false,
	hasSecurityPosture: context.hasSecurityPosture ?? false,
	hasSecurityAudit: context.hasSecurityAudit ?? false,
	hasAlertFlows: context.hasAlertFlows ?? false,
	hasSmartAlerts: context.hasSmartAlerts ?? false,
	aiCardGate: context.aiCardGate ?? null,
	profilesAccess: context.profilesAccess ?? "unknown",
	requiresSession: isClerkAuthEnabled,
})

/** A desktop viewport: what tests, labs and parity renders draw at. */
export const DESKTOP_MEDIA: MediaFlags = { isMobile: false, isBelowSm: false, isBelowLg: false }

/** A context for tests, labs and parity renders: `PageContext`'s defaults over `orgId` and `timeZone`. */
export const fixtureNativeContext = (fields: {
	readonly orgId: string
	readonly timeZone: string
	readonly requiresSession?: boolean
	readonly hasSecurityPosture?: boolean
	readonly hasSecurityAudit?: boolean
	readonly hasAlertFlows?: boolean
	readonly hasSmartAlerts?: boolean
	/** Defaults to `hasSmartAlerts`; true alone is an org whose plan ended. */
	readonly canReadSmartAlerts?: boolean
	readonly profilesAccess?: ProfilesAccess
	readonly platform?: Platform
}): NativePageContext => ({
	orgId: OrgId.make(fields.orgId),
	pinnedNamespace: null,
	timeZone: fields.timeZone,
	infra: null,
	audience: "operator",
	hasLlmEvals: false,
	hasSecurityPosture: fields.hasSecurityPosture ?? false,
	hasSecurityAudit: fields.hasSecurityAudit ?? false,
	hasAlertFlows: fields.hasAlertFlows ?? false,
	hasSmartAlerts: fields.hasSmartAlerts ?? false,
	canReadSmartAlerts: fields.canReadSmartAlerts ?? fields.hasSmartAlerts ?? false,
	aiCardGate: null,
	profilesAccess: fields.profilesAccess ?? "unknown",
	requiresSession: fields.requiresSession ?? false,
	...Option.match(Option.fromUndefinedOr(fields.platform), {
		onNone: () => undefined,
		onSome: (platform) => ({ platform }),
	}),
})

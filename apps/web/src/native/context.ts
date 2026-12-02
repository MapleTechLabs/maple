// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * What every native page gets beside its route props: the root's whole `PageContext` and the
 * media flags, as one Schema the island keeps current through `setProps`. Absent context fields
 * arrive with their defaults, so a page reads plain values.
 */
import { OrgId } from "@maple/domain"
import { InfraSurfaceLiteral } from "@maple/domain/http"
import { Schema } from "effect"
import { INTEGRATION_IDS } from "../data/infra-surfaces"
import { isClerkAuthEnabled } from "../platform/auth-mode"
import type { PageContext, PageViewInputs } from "./page-context"
import { NavAudience, NavSurface } from "./root/shell/nav"

/** The shell's infra surfaces (`ShellInfraSurfaces`), `remembered` as `null` when there is none. */
export const NativeInfraSurfaces = Schema.Struct({
	presence: Schema.NullOr(Schema.Array(InfraSurfaceLiteral)),
	isPresenceFailed: Schema.Boolean,
	integrations: Schema.Record(Schema.Literals(INTEGRATION_IDS), Schema.NullOr(Schema.Boolean)),
	remembered: Schema.NullOr(Schema.Array(NavSurface)),
})
export type NativeInfraSurfaces = typeof NativeInfraSurfaces.Type

/** `PageContext` with its defaults applied: no infra off the shell, an operator, no rollouts, no AI gate. */
export const NativePageContext = Schema.Struct({
	orgId: OrgId,
	pinnedNamespace: Schema.NullOr(Schema.String),
	timeZone: Schema.String,
	infra: Schema.NullOr(NativeInfraSurfaces),
	audience: NavAudience,
	hasProfiling: Schema.Boolean,
	hasLlmEvals: Schema.Boolean,
	/** The org is in the `securityPosture` rollout (All findings, Compliance, repository scans). */
	hasSecurityPosture: Schema.Boolean,
	aiCardGate: Schema.NullOr(Schema.Literals(["trial", "no_plan"])),
	/** Permissions come from the session (Clerk); self-hosted mode has none and holds every permission. */
	requiresSession: Schema.Boolean,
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

/** The rail sheet the shell holds open, as the envelope carries it (absent: none). */
export const openRailOf = (inputs: PageViewInputs): Pick<NativePageEnvelope, "openRail"> =>
	inputs.openRail === undefined || inputs.openRail === null ? {} : { openRail: inputs.openRail }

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
					integrations: context.infra.integrations,
					remembered: context.infra.remembered ?? null,
				},
	audience: context.audience ?? "operator",
	hasProfiling: context.hasProfiling ?? false,
	hasLlmEvals: context.hasLlmEvals ?? false,
	hasSecurityPosture: context.hasSecurityPosture ?? false,
	aiCardGate: context.aiCardGate ?? null,
	requiresSession: isClerkAuthEnabled,
})

export const mediaFlagsOf = (inputs: PageViewInputs): MediaFlags => ({
	isMobile: inputs.isMobile ?? false,
	isBelowSm: inputs.isBelowSm ?? false,
	isBelowLg: inputs.isBelowLg ?? false,
})

/** A desktop viewport: what tests, labs and parity renders draw at. */
export const DESKTOP_MEDIA: MediaFlags = { isMobile: false, isBelowSm: false, isBelowLg: false }

/** A context for tests, labs and parity renders: `PageContext`'s defaults over `orgId` and `timeZone`. */
export const fixtureNativeContext = (fields: {
	readonly orgId: string
	readonly timeZone: string
	readonly requiresSession?: boolean
	readonly hasSecurityPosture?: boolean
}): NativePageContext => ({
	orgId: OrgId.make(fields.orgId),
	pinnedNamespace: null,
	timeZone: fields.timeZone,
	infra: null,
	audience: "operator",
	hasProfiling: false,
	hasLlmEvals: false,
	hasSecurityPosture: fields.hasSecurityPosture ?? false,
	aiCardGate: null,
	requiresSession: fields.requiresSession ?? false,
})

// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** What every Security page's tests and labs share: the props envelope and dropped app requests. */
import * as Policy from "@maple/domain/policy"
import { Effect } from "effect"
import { DESKTOP_MEDIA, fixtureNativeContext, type NativePageEnvelope } from "../../context"
import { ReadSessionGrants } from "../../queries/session-grants"

/** One fixed instant, so relative times and day counts never move. */
export const SECURITY_NOW_MS = Date.UTC(2026, 9, 31, 14, 32)

/**
 * The hosted product at UTC on a desktop, in the `securityPosture` rollout: the session says what
 * the viewer may read, as the lab displays it.
 */
export const securityFixtureEnvelope = (orgId: string, requiresSession = true): NativePageEnvelope => ({
	context: fixtureNativeContext({
		orgId,
		timeZone: "UTC",
		requiresSession,
		hasSecurityPosture: true,
		hasSecurityAudit: true,
	}),
	media: DESKTOP_MEDIA,
})

/** The grants the session answers: every permission, an engineer's, or never (still reading). */
export type FixtureGrants = "admin" | "member" | "unread"

export const grantsLayer = (grants: FixtureGrants) =>
	ReadSessionGrants.toLayer(() =>
		grants === "unread"
			? Effect.never
			: Effect.succeed(grants === "admin" ? Policy.allPermissions : Policy.grantsOf(["org:engineer"])),
	)

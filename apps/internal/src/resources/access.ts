/**
 * Cloudflare Access in front of internal.maple.dev: one self-hosted application, all paths,
 * `@maple.dev` emails through the one-time PIN login only. The Worker enrolls itself, so its
 * workers.dev and preview URLs are gated too, and still checks the JWT on every request.
 */
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as RemovalPolicy from "alchemy/RemovalPolicy"
import { Effect } from "effect"
import { ALLOWED_EMAIL_DOMAIN } from "../access/verify.ts"

export const internalAccessApplication = (domain: string) =>
	Effect.gen(function* () {
		// One per account; alchemy adopts the existing one by type when Cloudflare already made it.
		// Retained: it is the account's shared OTP login, so removing this app must never delete it.
		const oneTimePin = yield* Cloudflare.Access.IdentityProvider("internal-one-time-pin", {
			type: "onetimepin",
			name: "One-time PIN",
		}).pipe(RemovalPolicy.retain())
		return yield* Cloudflare.Access.Application("internal-access", {
			type: "self_hosted",
			name: "Maple internal dashboard",
			domain,
			sessionDuration: "24h",
			allowedIdps: [oneTimePin.identityProviderId],
			autoRedirectToIdentity: true,
			appLauncherVisible: false,
			httpOnlyCookieAttribute: true,
			sameSiteCookieAttribute: "lax",
			policies: [
				{
					name: "Maple staff",
					decision: "allow",
					include: [{ emailDomain: ALLOWED_EMAIL_DOMAIN }],
				},
			],
		})
	})

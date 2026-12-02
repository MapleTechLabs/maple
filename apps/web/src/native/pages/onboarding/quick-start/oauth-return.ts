import type { OAuthReturnFlow } from "@maple/domain/http"
import { Clock, Effect, Option } from "effect"
import type { StackPlatform } from "../../../../page/onboarding/onboarding-stack"
import { browserStorage, peekOAuthReturn } from "../../../../platform/oauth-return-stash"

/** The connect drawer's platform for each OAuth flow that returns into it. */
const PLATFORM_OF_FLOW = {
	cloudflare: "cloudflare",
	planetscale: "planetscale",
	supabase: "supabase",
	github: null,
	linear: null,
	google: null,
	chat_install: null,
	chat_identity: null,
} satisfies { readonly [K in OAuthReturnFlow]: StackPlatform | null }

/**
 * A provider's OAuth return waiting in this tab (a connect popup, or a redirect that came back
 * here): its platform, so the drawer opens and its flow finishes the return.
 */
export const pendingOAuthPlatform: Effect.Effect<Option.Option<StackPlatform>> = Effect.gen(function* () {
	const now = yield* Clock.currentTimeMillis
	const stashed = yield* peekOAuthReturn(browserStorage, now)
	return Option.flatMap(stashed, (request) => Option.fromNullishOr(PLATFORM_OF_FLOW[request.flow]))
})

// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The detail page's writes: the shared disconnect, finishing an OAuth return, and product events. */
import { Command } from "@effect/ui"
import { GithubSelectInstallationRequest } from "@maple/domain/http"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { trackProduct } from "../../../../data/analytics"
import { disconnectMutation } from "../../../../page/integrations/disconnect"
import { completeOAuthReturn, OAuthReturnOutcome } from "../../../../page/integrations/oauth-return"
import { MapleApiV2Client, MapleInternalApiClient } from "../../../../platform/api-clients"

/** The provider's disconnect; answers the `DISCONNECTS` key its toast and re-reads come from. */
export class DisconnectIntegration extends Command.Service<DisconnectIntegration>()(
	"integrations/DisconnectIntegration",
	{ args: { integration: Schema.String }, success: Schema.String, error: LoadFailure },
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const context = yield* Effect.context<MapleInternalApiClient | MapleApiV2Client>()
			return ({ integration }) =>
				disconnectMutation(integration).pipe(
					Effect.mapError(toLoadFailure),
					Effect.provideContext(context),
				)
		}),
	)
}

/** The provider return stashed at boot, finished once; `null` when there is none. */
export class CompleteOAuthReturn extends Command.Service<CompleteOAuthReturn>()(
	"integrations/CompleteOAuthReturn",
	{ args: {}, success: Schema.NullOr(OAuthReturnOutcome) },
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const context = yield* Effect.context<MapleInternalApiClient>()
			return () => Effect.provideContext(completeOAuthReturn, context)
		}),
	)
}

/** `integration_connected` / `integration_disconnected` for a provider. */
export class TrackIntegration extends Command.Service<TrackIntegration>()("integrations/TrackIntegration", {
	args: {
		event: Schema.Literals(["integration_connected", "integration_disconnected"]),
		provider: Schema.String,
	},
}) {
	static readonly layer = this.toLayer(({ event, provider }) => trackProduct(event, { provider }))
}

/** Connects the GitHub account picked from an authorization's verified selection. */
export class SelectGithubInstallation extends Command.Service<SelectGithubInstallation>()(
	"integrations/SelectGithubInstallation",
	{ args: { state: Schema.String, installationId: Schema.String }, error: LoadFailure },
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return ({ state, installationId }) =>
				client.integrations
					.githubSelectInstallation({
						payload: new GithubSelectInstallationRequest({ state, installationId }),
					})
					.pipe(Effect.asVoid, Effect.mapError(toLoadFailure))
		}),
	)
}

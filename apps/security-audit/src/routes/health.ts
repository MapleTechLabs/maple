/**
 * Liveness, answered without touching the layer graph, the database, or a binding.
 */
import { Config, Effect, Option } from "effect"
import { HttpServerResponse } from "effect/http"

export const healthResponse = Effect.map(
	Effect.orElseSucceed(Config.option(Config.String("COMMIT_SHA")), () => Option.none<string>()),
	(revision) =>
		HttpServerResponse.text("OK", {
			headers: Option.match(revision, {
				onNone: () => undefined,
				onSome: (sha) => ({ "x-maple-revision": sha }),
			}),
		}),
)

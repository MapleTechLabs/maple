import * as Config from "effect/Config"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import { Schema, String as Str } from "effect"

/**
 * Connection settings for the Maple public v2 API.
 *
 * Every Maple provider resolves its base URL and credential from this
 * service. `Maple.providers()` wires it from the environment by default
 * ({@link fromEnv}); use `Maple.providersWithDependencies()` when supplying
 * your own layer to point at a different deployment or source the key from
 * elsewhere.
 */
export class MapleEnvironment extends Context.Service<
	MapleEnvironment,
	{
		/** Base URL of the Maple API, without a trailing slash. */
		readonly baseUrl: string
		/** A Maple API key (`maple_ak_…`) with the scopes the declared resources need. */
		readonly apiKey: Redacted.Redacted
	}
>()("Maple::Environment") {}

export const DEFAULT_BASE_URL = "https://api.maple.dev"

class MissingMapleApiKeyError extends Schema.TaggedError<MissingMapleApiKeyError>()(
	"@maple/alchemy/MissingMapleApiKeyError",
	{ message: Schema.String },
) {}

const nonEmptyRedactedEnv = (name: string) =>
	Config.option(Config.Redacted(name)).pipe(
		Config.map(Option.filter((v) => Str.trim(Redacted.value(v)) !== "")),
	)

/**
 * Resolve the Maple environment from process env:
 *
 * - `MAPLE_API_KEY` (or `MAPLE_API_TOKEN`, required) — a `maple_ak_…` API key. Ingest keys and
 *   alert rules/destinations need a key backed by an engineer or org admin, unrestricted API
 *   keys an org admin's; dashboards need the `dashboards:write` scope.
 * - `MAPLE_API_URL` (optional) — defaults to `https://api.maple.dev`.
 */
export const fromEnv = () =>
	Layer.effect(
		MapleEnvironment,
		Effect.gen(function* () {
			const primary = yield* nonEmptyRedactedEnv("MAPLE_API_KEY")
			const resolved = Option.isSome(primary) ? primary : yield* nonEmptyRedactedEnv("MAPLE_API_TOKEN")
			const apiKey = Option.isSome(resolved)
				? resolved.value
				: yield* new MissingMapleApiKeyError({
						message: "MAPLE_API_KEY (or MAPLE_API_TOKEN) must be set and non-empty",
					})
			const baseUrl = yield* Config.String("MAPLE_API_URL").pipe(Config.withDefault(DEFAULT_BASE_URL))
			return { baseUrl: Str.replace(/\/+$/, "")(baseUrl), apiKey }
			// oxlint-disable-next-line maple/no-effect-or-die -- a missing MAPLE_API_KEY is a misconfigured deploy
		}).pipe(Effect.orDie),
	)

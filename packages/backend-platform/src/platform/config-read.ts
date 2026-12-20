import { Config, Effect } from "effect"

/**
 * Read a domain `Config` composed purely of optional or defaulted values.
 *
 * Missing keys resolve to `Option.none()` or their declared default rather than failing;
 * `Effect.orDie` keeps a broken `ConfigProvider` as a defect without leaking `ConfigError`
 * into every service layer's typed error channel.
 */
export const readOptionalConfig = <A>(config: Config.Config<A>): Effect.Effect<A> =>
	// oxlint-disable-next-line maple/no-effect-or-die -- Boot-time optional/defaulted config; invalid provider values are startup defects.
	Effect.orDie(config)

import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Provider from "alchemy/Provider"
import { Resource } from "alchemy/Resource"
import { declared, lifecycle } from "./lifecycle"
import { MapleApi } from "./MapleApi"
import { MapleErrorTags } from "./errors"
import type { Providers } from "./Providers"

/** Source props, in the v2 `POST /v2/sources` wire shape. */
export interface SourceProps {
	/** Adopt this existing source instead of creating one. It cannot change after the first deploy. */
	sourceId?: string
	name: string
	/** What sends the data. Changing it replaces the source. */
	platform:
		| "opentelemetry"
		| "nodejs"
		| "python"
		| "go"
		| "java"
		| "dotnet"
		| "ruby"
		| "php"
		| "rust"
		| "browser"
		| "kubernetes"
		| "docker"
		| "host"
		| "cloudflare_ai_gateway"
		| "claude_code"
	description?: string | null
	/** Unset or `null` allows every signal. */
	allowed_signals?: ReadonlyArray<"traces" | "logs" | "metrics" | "sessions" | "events"> | null
	/** Maximum requests per second. */
	rate_limit_rps?: number | null
	/** Stamped on everything it sends: `set` overwrites, `default` fills in a missing one. */
	resource_attributes?: ReadonlyArray<{
		readonly key: string
		readonly value: string
		readonly mode: "set" | "default"
	}>
	/** RFC 3339 time the token stops working. */
	expires_at?: string | null
}

export type Source = Resource<
	"Maple.Source",
	SourceProps,
	{
		/** The `src_…` public ID. */
		sourceId: string
		name: string
		/** The visible start of the token. */
		keyPrefix: string | null
		/** The `maple_src_…` ingest token, or `null` for an adopted source or a token rolled in Maple: the API returns it only once. */
		secret: Redacted.Redacted | null
		/** Observed declared fields, used by Alchemy sync to detect drift. */
		configuration: Record<string, unknown>
	},
	never,
	Providers
>

/**
 * A source of telemetry with its own ingest token, limits and attributes. The token is returned
 * once and kept in Alchemy state: protect the state as a credential.
 *
 * @example
 * ```typescript
 * const source = yield* Maple.Source("checkout-staging", {
 *   name: "Checkout staging",
 *   platform: "nodejs",
 *   allowed_signals: ["traces", "logs"],
 * })
 * // source.secret is the ingest token: pass it into another resource's env.
 * ```
 */
export const Source = Resource<Source>("Maple.Source")

const body = (props: SourceProps) => declared(props, "sourceId")

export const SourceProvider = () =>
	Provider.effect(
		Source,
		Effect.map(MapleApi, (api) =>
			lifecycle<SourceProps, Source["Attributes"]>(api, {
				collection: "/v2/sources",
				notFound: MapleErrorTags.sourceNotFound,
				idKey: "sourceId",
				body,
				createOnly: "platform",
				cleared: {
					description: null,
					allowed_signals: null,
					rate_limit_rps: null,
					resource_attributes: [],
					expires_at: null,
				},
				attributes: (wire, configuration, output) => ({
					sourceId: wire.id,
					name: wire.name,
					keyPrefix: typeof wire.key_prefix === "string" ? wire.key_prefix : null,
					secret:
						typeof wire.secret === "string"
							? Redacted.make(wire.secret)
							: output !== undefined && output.keyPrefix === wire.key_prefix
								? output.secret
								: null,
					configuration,
				}),
			}),
		),
	)

/** @internal Exposed for the in-repo contract test against `@maple/domain`. */
export const _sourceCreateBody = body

import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Provider from "alchemy/Provider"
import { Resource } from "alchemy/Resource"
import { declared, lifecycle } from "./lifecycle"
import { MapleApi } from "./MapleApi"
import { MapleErrorTags } from "./errors"
import type { Providers } from "./Providers"

/** Scrape target props, in the v2 `POST /v2/scrape_targets` wire shape. */
export interface ScrapeTargetProps {
	/** Adopt this existing target instead of creating one. It cannot change after the first deploy. */
	scrapeTargetId?: string
	name: string
	/** The metrics endpoint. Leave it out for `planetscale`. */
	url?: string
	/** Defaults to `prometheus`. Changing it replaces the target. */
	target_type?: "prometheus" | "planetscale"
	/** `planetscale`: the PlanetScale organization. */
	organization?: string | null
	include_branches?: ReadonlyArray<string>
	exclude_branches?: ReadonlyArray<string>
	/** Seconds between scrapes, 5 to 300. */
	scrape_interval_seconds?: number
	/** Labels added to every series, as a JSON object string. */
	labels_json?: string | null
	/** Defaults to `none`, or `token` for `planetscale`. */
	auth_type?: "none" | "bearer" | "basic" | "token" | "planetscale_oauth"
	/**
	 * A JSON string: `{ token }` for `bearer`, `{ username, password }` for `basic`, `{ tokenId, tokenSecret }`
	 * for `token`. Write-only: sent again whenever a prop changes. To remove it, set `auth_type` to `none`.
	 */
	auth_credentials?: string | Redacted.Redacted | null
	/** `service.name` given to the scraped series. */
	service_name?: string | null
	/** Defaults to `true`. */
	enabled?: boolean
}

export type ScrapeTarget = Resource<
	"Maple.ScrapeTarget",
	ScrapeTargetProps,
	{
		/** The `scrp_…` public ID. */
		scrapeTargetId: string
		name: string
		/** Observed declared fields, used by Alchemy sync to detect drift. */
		configuration: Record<string, unknown>
	},
	never,
	Providers
>

/**
 * A Prometheus-format endpoint Maple scrapes for metrics.
 *
 * @example
 * ```typescript
 * yield* Maple.ScrapeTarget("node-exporter", {
 *   name: "node-exporter",
 *   url: "https://metrics.example.com/metrics",
 *   auth_type: "bearer",
 *   auth_credentials: Redacted.make(JSON.stringify({ token: process.env.METRICS_TOKEN! })),
 * })
 * ```
 */
export const ScrapeTarget = Resource<ScrapeTarget>("Maple.ScrapeTarget")

const body = (props: ScrapeTargetProps, olds?: ScrapeTargetProps): Record<string, unknown> => ({
	// The API's default, so writing it out later is not a replacement. An adopted target has its own.
	...(props.scrapeTargetId === undefined ? { target_type: "prometheus" } : undefined),
	// Like the other removed props, but the default depends on the target.
	...(olds?.auth_type === undefined
		? undefined
		: { auth_type: props.target_type === "planetscale" ? "token" : "none" }),
	...declared(props, "scrapeTargetId"),
	...(Redacted.isRedacted(props.auth_credentials)
		? { auth_credentials: Redacted.value(props.auth_credentials) }
		: undefined),
})

export const ScrapeTargetProvider = () =>
	Provider.effect(
		ScrapeTarget,
		Effect.map(MapleApi, (api) =>
			lifecycle<ScrapeTargetProps, ScrapeTarget["Attributes"]>(api, {
				collection: "/v2/scrape_targets",
				notFound: MapleErrorTags.scrapeTargetNotFound,
				idKey: "scrapeTargetId",
				body,
				createOnly: "target_type",
				writeOnly: "auth_credentials",
				cleared: {
					organization: null,
					include_branches: [],
					exclude_branches: [],
					scrape_interval_seconds: 15,
					labels_json: null,
					service_name: null,
					enabled: true,
				},
				attributes: (wire, configuration) => ({
					scrapeTargetId: wire.id,
					name: wire.name,
					configuration,
				}),
			}),
		),
	)

/** @internal Exposed for the in-repo contract test against `@maple/domain`. */
export const _scrapeTargetCreateBody = body

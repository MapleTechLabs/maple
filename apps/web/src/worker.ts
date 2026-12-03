/**
 * The dashboard's Worker at `app.maple.dev` (and every region and stage), built by
 * `Cloudflare.Website.Vite`: one `vite build` for client and server. `VITE_*` env keys are
 * inlined into the client; other keys are Worker bindings. The same code also deploys as
 * Safesight (`VITE_BRAND=safesight`) wherever the stage has a `safesightWeb` host.
 */
import {
	ApiWorker,
	MapleStack,
	mapleSiteProps,
	prdOrigin,
	resolveDeploymentEnvironment,
	resolveRegionAppUrls,
} from "@maple/infra/cloudflare"
import { DEFAULT_MAPLE_REGION } from "@maple/domain/organization-regions"
import { siteBuildMemo } from "@maple/infra/worker-build"
import { commitSha, plainFrom, selfObservabilityEnv } from "@maple/infra/env"
import { resolveWorkerEnv } from "@maple/infra/secret-guard"
import * as Cloudflare from "@alchemy.run/cloudflare"
import type { BrandId } from "@maple/domain/brand"
import { Effect, Schema } from "effect"
import { API_PROXY_PREFIX } from "./api-proxy.ts"
import { ASSET_HEADER_RULES } from "./document-headers.ts"
import { WORKER_FIRST_PATHS } from "./worker-first.ts"

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

/**
 * A Safesight build on prd is a Clerk satellite: it signs in on the Maple app and comes back.
 * Previews run Clerk's development instance, which has no satellite domain, so they sign in on
 * their own host.
 */
const clerkSatelliteEnv = (mapleHost: string) => ({
	VITE_CLERK_SATELLITE_DOMAIN: "safesight.dev",
	VITE_CLERK_SIGN_IN_URL: `https://${mapleHost}/sign-in`,
	VITE_CLERK_SIGN_UP_URL: `https://${mapleHost}/sign-up`,
})

const webProps = (brand: BrandId) =>
	Effect.gen(function* () {
		const stack = yield* MapleStack
		const { stage, region, domains, urls, profile } = stack
		const api = yield* ApiWorker
		const host = brand === "safesight" ? domains.safesightWeb : domains.web
		return {
			// `web` names the existing `maple-web` Worker; Safesight gets its own.
			...mapleSiteProps(brand === "safesight" ? "safesight-web" : "web", stack),
			rootDir: new URL("..", import.meta.url).pathname,
			main: "src/worker-entry.ts",
			assets: {
				// Deep links serve the shell in place; otherwise hard reloads 307 to "/".
				notFoundHandling: "single-page-application" as const,
				// Or the SPA fallback answers the API proxy and the image routes with the shell.
				runWorkerFirst: [...WORKER_FIRST_PATHS],
				// App routes and hashed assets are served here, not worker-first, so their headers are too.
				headers: ASSET_HEADER_RULES,
			},
			memo: siteBuildMemo(),
			workersDev: true,
			...(host !== undefined && { domain: host }),
			env: {
				// Share previews go over the service binding, which still needs an absolute URL.
				...(urls.api === "" ? undefined : { MAPLE_API_BASE_URL: urls.api }),
				API: api,
				...(yield* resolveWorkerEnv("web", selfObservabilityEnv(stage, region))),
				// Client build inputs: a change here rebuilds with no source change.
				// Same-origin through the proxy where the stage has an app domain.
				VITE_API_BASE_URL:
					host !== undefined && urls.api !== "" ? `https://${host}${API_PROXY_PREFIX}` : urls.api,
				...(brand === "safesight"
					? {
							VITE_BRAND: brand,
							// Its telemetry pages send an org to Maple's plan page; telemetry needs a Maple plan.
							...(domains.web !== undefined && {
								VITE_MAPLE_APP_URL: `https://${domains.web}`,
							}),
						}
					: // The Maple app lets sign-in send a user back to Safesight, and brands that page for it.
						domains.safesightWeb !== undefined && {
							VITE_SAFESIGHT_APP_URL: `https://${domains.safesightWeb}`,
						}),
				...(brand === "safesight" && stage.kind === "prd" && domains.web !== undefined
					? clerkSatelliteEnv(domains.web)
					: undefined),
				VITE_API_PUBLIC_URL: urls.api,
				VITE_INGEST_URL: urls.ingest,
				// The app's own telemetry. A preview's gateway knows none of Maple's internal keys, and the
				// EU gateway does not know the US internal org's: both report to the US, as the EU API does.
				VITE_MAPLE_SELF_INGEST_URL:
					stage.kind === "pr"
						? yield* plainFrom(["VITE_INGEST_URL"], prdOrigin("ingest"))
						: stage.kind === "prd" && region !== DEFAULT_MAPLE_REGION
							? prdOrigin("ingest")
							: urls.ingest,
				VITE_ELECTRIC_SYNC_URL: urls.electricSync,
				// A `preview:web` stage has no Electric, so its shape proxy can only 503 (as electric-sync's env).
				...(stage.kind === "pr" && !profile.deploys.electric
					? { VITE_ELECTRIC_SYNC_DISABLED: "1" }
					: undefined),
				// The status Worker's origin for public page links; empty hides them (a stage without a status domain).
				VITE_STATUS_PAGE_BASE_URL: urls.status,
				// Orgs living in another region are redirected to that region's app.
				VITE_MAPLE_REGION: region,
				VITE_MAPLE_REGION_APP_URLS: yield* encodeJson(resolveRegionAppUrls(stage, brand)),
				VITE_MAPLE_AUTH_MODE: yield* plainFrom(
					["VITE_MAPLE_AUTH_MODE", "MAPLE_AUTH_MODE"],
					"self_hosted",
				),
				VITE_CLERK_PUBLISHABLE_KEY: yield* plainFrom(
					["VITE_CLERK_PUBLISHABLE_KEY", "CLERK_PUBLISHABLE_KEY"],
					"",
				),
				VITE_MAPLE_INGEST_KEY: yield* plainFrom(
					["VITE_MAPLE_INGEST_KEY", "MAPLE_OTEL_PUBLIC_INGEST_KEY"],
					"",
				),
				// Browser telemetry's `deployment.environment.name`, matching the Worker's (`pr-<n>` on previews).
				VITE_MAPLE_ENVIRONMENT: resolveDeploymentEnvironment(stage),
				// Stamped onto browser telemetry as `vcs.ref.head.revision` / `service.version`.
				VITE_COMMIT_SHA: yield* commitSha("VITE_COMMIT_SHA"),
			},
		}
	}).pipe(
		// oxlint-disable-next-line maple/no-effect-or-die -- `Website.Vite` requires `never` errors; every `plainFrom` here has a default.
		Effect.orDie,
	)

// Alchemy keys state by logical id: renaming `app` replaces the Worker behind `app.maple.dev`.
export default class Web extends Cloudflare.Website.Vite<Web>()("app", webProps("maple")) {}

/** The Safesight app (`app.safesight.dev`): the same build with `VITE_BRAND=safesight`, the same API. */
export class SafesightWeb extends Cloudflare.Website.Vite<SafesightWeb>()(
	"safesight-app",
	webProps("safesight"),
) {}

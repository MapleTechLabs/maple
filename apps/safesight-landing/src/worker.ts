/**
 * The Safesight marketing site (`safesight.dev`): the Astro static build behind a small Worker
 * (`./worker-entry`) adding security headers and the 404 page. Shared app: US prd deploys it.
 */
import {
	assetWorkerObservability,
	MapleStack,
	mapleSiteProps,
	WORKER_COMPATIBILITY_DATE,
	WorkersObservabilityDestinations,
} from "@maple/infra/cloudflare"
import { siteBuildMemo } from "@maple/infra/worker-build"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Effect } from "effect"

/** The site's hostname: prd in `us` only, like Maple's own landing. Previews use workers.dev. */
const SAFESIGHT_LANDING_DOMAIN = "safesight.dev"

const props = Effect.gen(function* () {
	const stack = yield* MapleStack
	const destinations = yield* WorkersObservabilityDestinations
	const isPrdUs = stack.stage.kind === "prd" && stack.region === "us"
	return {
		...mapleSiteProps("safesight-landing", stack),
		command: "bun run build",
		cwd: new URL("..", import.meta.url).pathname,
		outdir: "dist",
		main: new URL("./worker-entry.ts", import.meta.url).href,
		// Assets answer before the Worker otherwise, so no page would get the security headers.
		assets: { runWorkerFirst: true },
		memo: siteBuildMemo(),
		compatibility: { date: WORKER_COMPATIBILITY_DATE },
		observability: assetWorkerObservability(destinations),
		workersDev: true,
		...(isPrdUs && { domain: SAFESIGHT_LANDING_DOMAIN }),
	}
}).pipe(
	// oxlint-disable-next-line maple/no-effect-or-die -- staticSite requires `never` errors; a failure here is unreadable stack config.
	Effect.orDie,
)

// Alchemy keys state by logical id: renaming `safesight-landing` replaces the Worker behind safesight.dev.
export default class SafesightLanding extends Cloudflare.Website.StaticSite<SafesightLanding>()(
	"safesight-landing",
	props,
) {}

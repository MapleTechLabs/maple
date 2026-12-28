import { MapleEffectUi } from "@maple-dev/effect-sdk/effect-ui"
import { ANTICIPATED_ERROR_IDENTIFIERS, isAnticipatedErrorIdentifier } from "@maple/domain/anticipated-errors"
import { selfIngestUrl } from "./ingest-url"
import { WEB_SERVICE_NAME } from "./service-identity"
import { Layer, Option, Predicate, String as Str } from "effect"
import { fromString } from "@/route/url"
import { urlToAppRoute } from "../route"
import { makeSelfTelemetryUrlSanitizer } from "./telemetry-url"

const HOSTED_INGEST_ORIGINS: ReadonlySet<string> = new Set([
	"https://ingest.maple.dev",
	"https://ingest.eu.maple.dev",
])

/**
 * Hosted Maple ingest rejects keyless writes with 401, so self-hosted and local builds without
 * `VITE_MAPLE_INGEST_KEY` skip self-telemetry unless pointed at a custom ingest or proxy endpoint.
 */
export const shouldEnableSelfTelemetry = (endpoint: string, ingestKey: string | undefined): boolean => {
	if (Str.trim(ingestKey ?? "") !== "") return true
	if (!URL.canParse(endpoint)) return true
	const parsed = new URL(endpoint)
	const pathname = Str.replace(/\/+$/, "")(parsed.pathname)
	return !(pathname === "" && HOSTED_INGEST_ORIGINS.has(parsed.origin))
}

/** A query failure kept as plain data, `{ tag }` (`CommitFailure`), whose API error is an expected 4xx. */
export const isAnticipatedTagFailure = (error: unknown): boolean =>
	Predicate.hasProperty(error, "tag") &&
	typeof error.tag === "string" &&
	isAnticipatedErrorIdentifier(error.tag)

const isSelfTelemetryEnabled = () =>
	shouldEnableSelfTelemetry(selfIngestUrl, import.meta.env.VITE_MAPLE_INGEST_KEY)

/** `navigate ServiceDetail`, not one span name per service, trace or dashboard id. */
const routeName = (pathname: string): string =>
	Option.match(fromString(`https://maple.invalid${pathname}`), {
		// The span name is never the raw path: it can hold ids from customer telemetry.
		onNone: () => "NotFound",
		onSome: (url) => urlToAppRoute(url)._tag,
	})

/**
 * The app's own telemetry: service, ingest, anticipated errors, replay and privacy switches.
 * `maple.web.app` names the frontend that sent it.
 */
const makeSharedConfig = () => ({
	serviceName: WEB_SERVICE_NAME,
	endpoint: selfIngestUrl,
	ingestKey: import.meta.env.VITE_MAPLE_INGEST_KEY,
	// The stage's name (`production`, `pr-<n>`, `development`); a preview build's MODE is `production` too.
	environment: import.meta.env.VITE_MAPLE_ENVIRONMENT || import.meta.env.MODE,
	serviceVersion: import.meta.env.VITE_COMMIT_SHA,
	attributes: {
		"service.namespace": "core",
		"maple.web.app": "effect-ui",
		"vcs.repository.url.full": "https://github.com/MapleTechLabs/maple",
		...(import.meta.env.VITE_COMMIT_SHA
			? { "vcs.ref.head.revision": import.meta.env.VITE_COMMIT_SHA }
			: undefined),
	},
	anticipatedErrorIdentifiers: [
		...ANTICIPATED_ERROR_IDENTIFIERS,
		"@maple/web/errors/WarehouseUnreachableError",
	],
	isAnticipatedError: isAnticipatedTagFailure,
	routeName,
	// Starts no child span, but it is the boot's longest step before the first data read.
	keepCommands: ["LoadClerk"],
	// LCP, INP and CLS as `browser.web_vital` logs, linked to the pageload span.
	webVitals: true,
	// A developer turns self-recording off with VITE_MAPLE_REPLAY=off (see .env.example).
	replay: {
		enabled: import.meta.env.VITE_MAPLE_REPLAY !== "off",
		// Every page shows customer telemetry, so replays keep layout and clicks, never text. No
		// canvas capture: chart pixels carry the same data as text.
		maskAllText: true,
	},
	privacy: {
		// Page, network and replay URLs carry filters and ids from customer telemetry.
		sanitizeUrl: makeSelfTelemetryUrlSanitizer(globalThis.location.origin),
		...(import.meta.env.VITE_MAPLE_COOKIE_DOMAIN
			? { cookieDomain: import.meta.env.VITE_MAPLE_COOKIE_DOMAIN }
			: undefined),
	},
})

/**
 * Effect UI telemetry for a lab mount (no root, no navigations): Command and query spans, failed
 * instances and slow phases, its exceptions sent through its own client. Built on first use.
 */
export const nativeTelemetry = Layer.suspend(() => {
	if (!isSelfTelemetryEnabled()) return Layer.empty
	const { routeName: _routeName, ...labConfig } = makeSharedConfig()
	const client = MapleEffectUi.make(labConfig)
	return MapleEffectUi.observe({
		captureException: client.captureException,
		// One frame: a view or flush over 16ms drops a frame, which the SDK's 50ms default does not report.
		slowPhases: { View: 16, Flush: 16 },
	})
})

/**
 * The native root's own telemetry: the same service, ingest, attributes, replay, web vitals and
 * privacy switches on the Effect UI adapter, which observes every Command, query and failed
 * instance and opens the `pageload <Route>` / `navigate <Route>` spans they parent under.
 */
export const makeNativeRootTelemetry = (): Readonly<{
	readonly layer: Layer.Layer<never>
	readonly navigated: (pathname: string) => void
}> => {
	if (!isSelfTelemetryEnabled()) {
		return { layer: Layer.empty, navigated: () => {} }
	}
	return MapleEffectUi.make({
		...makeSharedConfig(),
		// One frame, as for the labs above.
		slowPhases: { View: 16, Flush: 16 },
	})
}

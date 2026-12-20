import { MapleEffectUi } from "@maple-dev/effect-sdk/effect-ui"
import { ANTICIPATED_ERROR_IDENTIFIERS } from "@maple/domain/anticipated-errors"
import { selfIngestUrl } from "./ingest-url"
import { WEB_SERVICE_NAME } from "./service-identity"
import { Layer, Option } from "effect"
import { fromString } from "@/route/url"
import { urlToAppRoute } from "../route"
import { makeSelfTelemetryUrlSanitizer } from "./telemetry-url"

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
const sharedConfig = {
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
}

/**
 * Effect UI telemetry for a lab mount (no root, no navigations): Command and query spans, failed
 * instances and slow phases, its exceptions sent through its own client. Built on first use.
 */
export const nativeTelemetry = Layer.suspend(() => {
	const { routeName: _routeName, ...labConfig } = sharedConfig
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
export const makeNativeRootTelemetry = () =>
	MapleEffectUi.make({
		...sharedConfig,
		// One frame, as for the labs above.
		slowPhases: { View: 16, Flush: 16 },
	})

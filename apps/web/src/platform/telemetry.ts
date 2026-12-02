import { MapleEffectUi } from "@maple-dev/effect-sdk/effect-ui"
import { MapleFoldkit } from "@maple-dev/effect-sdk/foldkit"
import { ANTICIPATED_ERROR_IDENTIFIERS } from "@maple/domain/anticipated-errors"
import { selfIngestUrl } from "./ingest-url"
import { WEB_SERVICE_NAME } from "./service-identity"
import { Option } from "effect"
import { fromString } from "foldkit/url"
import { urlToAppRoute } from "../route"
import { sanitizeSelfTelemetryUrl } from "./telemetry-url"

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
const maple = MapleFoldkit.make({
	serviceName: WEB_SERVICE_NAME,
	endpoint: selfIngestUrl,
	ingestKey: import.meta.env.VITE_MAPLE_INGEST_KEY,
	// The stage's name (`production`, `pr-<n>`, `development`); a preview build's MODE is `production` too.
	environment: import.meta.env.VITE_MAPLE_ENVIRONMENT || import.meta.env.MODE,
	serviceVersion: import.meta.env.VITE_COMMIT_SHA,
	attributes: {
		"service.namespace": "core",
		"maple.web.app": "foldkit",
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
	// One frame: a view or patch over 16ms drops a frame, which the SDK's 50ms default does not report.
	slowPhases: { View: 16, Patch: 16 },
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
		sanitizeUrl: sanitizeSelfTelemetryUrl,
		...(import.meta.env.VITE_MAPLE_COOKIE_DOMAIN
			? { cookieDomain: import.meta.env.VITE_MAPLE_COOKIE_DOMAIN }
			: undefined),
	},
})

export const instrument = maple.instrument

/**
 * The same telemetry for Effect UI pages inside the Foldkit root (`native/island.ts`): Command and
 * query spans, failed instances and slow phases, on the tracer the Foldkit resources carry.
 */
export const nativeTelemetry = MapleEffectUi.observe({
	captureException: maple.captureException,
	// One frame, as for Foldkit's view and patch above.
	slowPhases: { View: 16, Flush: 16 },
})

/**
 * The native root's own telemetry (`VITE_MAPLE_NATIVE_ROOT`): the same service, ingest and
 * attributes on the Effect UI adapter, which observes every Command, query and failed instance.
 * Replay and web vitals stay with the Foldkit adapter until the Effect UI one carries them.
 */
export const makeNativeRootTelemetry = () =>
	MapleEffectUi.make({
		serviceName: WEB_SERVICE_NAME,
		endpoint: selfIngestUrl,
		ingestKey: import.meta.env.VITE_MAPLE_INGEST_KEY,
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
		slowPhases: { View: 16, Flush: 16 },
	})

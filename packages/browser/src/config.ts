import {
	type MapleIdentity,
	type MapleRegion,
	normalizeIdentity,
	type Persistence,
	type ResolvedIdentity,
	resolveIngestEndpoint,
	warnIfKeylessMapleIngest,
} from "@maple/browser-session"
import {
	type ReplayOptions,
	type ResolvedSignalOptions,
	resolveReplayOptions,
	resolveSignalOptions,
	type SignalOptions,
	type TracingSignalOptions,
} from "@maple/sdk-core"

export type { ConsoleLevel } from "@maple/sdk-core"

/** Public configuration for `MapleBrowser.init`. The signal groups are shared with the Effect SDK. */
export interface MapleBrowserConfig extends SignalOptions {
	/**
	 * Public ingest key (`maple_pk_...`), sent as `Authorization: Bearer …` and
	 * nothing else. Leave it unset when a proxy at `endpoint` adds auth: tracing
	 * and replay still run, sending without the header.
	 */
	readonly ingestKey?: string
	/** Service name reported on traces and stored on replay sessions. */
	readonly serviceName: string
	/**
	 * Region your Maple organization lives in: `"us"` (default,
	 * `https://ingest.maple.dev`) or `"eu"` (`https://ingest.eu.maple.dev`).
	 * Ingest keys belong to one region. Ignored when `endpoint` is set.
	 */
	readonly region?: MapleRegion
	/** Maple ingest base URL. Overrides `region`; use it for a proxy or self-hosted ingest. */
	readonly endpoint?: string
	/**
	 * Logical group this service belongs to, emitted as the OTel
	 * `service.namespace` resource attribute on traces. Optional.
	 */
	readonly serviceNamespace?: string
	/** Service version / commit SHA. */
	readonly serviceVersion?: string
	/** Deployment environment, e.g. "production". */
	readonly environment?: string
	/**
	 * Optional user id attached to replay sessions and future browser spans.
	 *
	 * @deprecated Pass `user` instead — it carries email, name, and the
	 * company/team grouping the Sessions UI can filter by.
	 */
	readonly userId?: string | null | undefined
	/** End-user identity attached to sessions and browser spans. */
	readonly user?: MapleIdentity | undefined
	readonly tracing?: TracingSignalOptions & {
		/** Default true. */
		readonly enabled?: boolean
		/**
		 * Auto-instrument `fetch()` to create network spans. Default true. Set
		 * false when another tracer (e.g. the Effect client SDK) already
		 * instruments requests — those spans feed the session via the published
		 * sink, and disabling this avoids redundant duplicate network spans.
		 */
		readonly instrumentFetch?: boolean
		/**
		 * Auto-instrument `XMLHttpRequest` (axios and older clients) the same way.
		 * Default true. Turn it off for the same reason as `instrumentFetch`.
		 */
		readonly instrumentXhr?: boolean
		/**
		 * Capture uncaught errors and unhandled promise rejections as error
		 * spans. Default true. Turn off only when another tracker already owns
		 * the page's global error handlers, or the same crash lands twice.
		 */
		readonly captureErrors?: boolean
		/**
		 * Cross-origin URLs whose `fetch()` requests carry the W3C `traceparent`
		 * header, so the browser span and your backend's span join one trace.
		 * Same-origin requests always carry it. A string is a URL prefix
		 * (`"https://api.example.com"` covers every path on that origin); a RegExp
		 * is tested against the full URL. Your API must allow the `traceparent`
		 * header in CORS.
		 */
		readonly propagateTraceHeaderCorsUrls?: ReadonlyArray<string | RegExp>
	}
	readonly replay?: ReplayOptions
	readonly privacy?: {
		/** Mask all `<input>` values. Default true. */
		readonly maskAllInputs?: boolean
		/**
		 * Mask all text in the rrweb recording and omit captured click target
		 * text from session events. Default false.
		 */
		readonly maskAllText?: boolean
		/**
		 * Store a persistent visitor id (localStorage) so unique visitors and
		 * new-vs-returning are measurable. Default true. Turning it off also
		 * purges any id already stored.
		 */
		readonly persistVisitorId?: boolean
		/**
		 * `"memory"` keeps everything in memory: no cookies, localStorage,
		 * sessionStorage or IndexedDB, and no visitor id. Each page load is a new
		 * session, so a reload splits a replay, and `transport.offline` keeps
		 * nothing. `"cookieless"` also stores nothing on the device, but the
		 * ingest gateway derives a visitor id that changes every UTC day, from a
		 * salt it deletes after two days: unique visitors are counted within a
		 * day, not across days, and new vs returning is unavailable. Consent, GPC,
		 * `respectDoNotTrack` and `persistVisitorId: false` still turn that id off. `"memory"` wins if
		 * two SDKs on the page disagree. Default `"browser"`.
		 */
		readonly persistence?: Persistence
		/**
		 * Scope the visitor-id cookie to the registered domain, so a marketing site
		 * and an app on sibling subdomains (`example.com` and `app.example.com`)
		 * resolve to the same visitor and a pre-signup visit links to the account it
		 * becomes. Default true. Set false to keep the cookie host-only.
		 */
		readonly crossSubdomainCookie?: boolean
		/**
		 * Explicit cookie `Domain=` (no leading dot), e.g. `"example.com"`. Defaults
		 * to the broadest domain the browser accepts, discovered by probing. `""`
		 * forces a host-only cookie.
		 */
		readonly cookieDomain?: string
		/** Capture nothing until `MapleBrowser.setConsent(true)`. Default false. */
		readonly requireConsent?: boolean
		/** Send `identify()`'s email to the warehouse. Default true. */
		readonly captureUserEmail?: boolean
		/** Treat `navigator.doNotTrack` like Global Privacy Control. Default false. */
		readonly respectDoNotTrack?: boolean
		/**
		 * Rewrite every URL before it leaves the page: session entry and exit
		 * URLs, event rows, network events, replay meta events, and span
		 * attributes. Runs after the built-in redaction, which already replaces
		 * the values of credential-shaped query and fragment parameters
		 * (`token`, `code`, `access_token`, `password`, …).
		 */
		readonly sanitizeUrl?: (url: string) => string
	}
}

export interface ResolvedConfig extends ResolvedSignalOptions {
	readonly ingestKey: string | undefined
	readonly serviceName: string
	readonly endpoint: string
	readonly serviceNamespace: string | undefined
	readonly serviceVersion: string | undefined
	readonly environment: string | undefined
	/** Mutable: `MapleBrowser.identify()` can attach/replace/clear the identity after init. */
	identity: ResolvedIdentity | undefined
	readonly tracingEnabled: boolean
	readonly tracingInstrumentFetch: boolean
	readonly tracingInstrumentXhr: boolean
	readonly tracingCaptureErrors: boolean
	readonly propagateTraceHeaderCorsUrls: ReadonlyArray<RegExp>
	readonly ignoreNetworkFailuresFor: ReadonlyArray<RegExp>
	readonly replayEnabled: boolean
	readonly replaySampleRate: number
	readonly replayOnErrorSampleRate: number
	readonly canvasFps: number | undefined
	readonly networkBodies:
		| { readonly urls: ReadonlyArray<string | RegExp>; readonly maxLength: number }
		| undefined
	readonly maskAllInputs: boolean
	readonly maskAllText: boolean
	readonly persistVisitorId: boolean
	readonly persistence: Persistence
	readonly crossSubdomainCookie: boolean
	readonly cookieDomain?: string
	readonly requireConsent: boolean
	readonly captureUserEmail: boolean
	readonly respectDoNotTrack: boolean
	readonly sanitizeUrl: ((url: string) => string) | undefined
}

/**
 * Resolve the identity from either the new `user` object or the legacy
 * `userId` string. `user` wins when both are set.
 */
export function resolveIdentity(config: {
	readonly user?: MapleIdentity | undefined
	readonly userId?: string | null | undefined
}): ResolvedIdentity | undefined {
	return normalizeIdentity(config.user ?? config.userId)
}

let warnedServiceName = false

export function resolveConfig(config: MapleBrowserConfig): ResolvedConfig {
	// Plain JS callers and env-driven configs can leave it out; every span would then be unattributed.
	if (typeof config.serviceName !== "string" || config.serviceName.trim() === "") {
		if (!warnedServiceName) {
			warnedServiceName = true
			console.warn(
				"[maple] init() needs a `serviceName`; telemetry is reported without one. Pass the name of your app.",
			)
		}
	}
	const endpoint = resolveIngestEndpoint({ endpoints: [config.endpoint], regions: [config.region] })
	warnIfKeylessMapleIngest({
		logPrefix: "[maple]",
		endpoint,
		hasIngestKey: Boolean(config.ingestKey),
		hint: "Pass `ingestKey`, or point `endpoint` at a proxy that adds it.",
	})
	const replay = resolveReplayOptions(config.replay)
	return {
		...resolveSignalOptions(config),
		ingestKey: config.ingestKey,
		serviceName: typeof config.serviceName === "string" ? config.serviceName : "",
		endpoint,
		serviceNamespace: config.serviceNamespace,
		serviceVersion: config.serviceVersion,
		environment: config.environment,
		identity: resolveIdentity(config),
		tracingEnabled: config.tracing?.enabled ?? true,
		tracingInstrumentFetch: config.tracing?.instrumentFetch ?? true,
		tracingInstrumentXhr: config.tracing?.instrumentXhr ?? true,
		tracingCaptureErrors: config.tracing?.captureErrors ?? true,
		propagateTraceHeaderCorsUrls: (config.tracing?.propagateTraceHeaderCorsUrls ?? []).map(urlMatcher),
		ignoreNetworkFailuresFor: (config.errors?.ignoreNetworkFailuresFor ?? []).map(urlMatcher),
		replayEnabled: replay.enabled,
		replaySampleRate: replay.sampleRate,
		replayOnErrorSampleRate: replay.onErrorSampleRate,
		canvasFps: replay.canvasFps,
		networkBodies: replay.networkBodies,
		maskAllInputs: config.privacy?.maskAllInputs ?? true,
		maskAllText: config.privacy?.maskAllText ?? false,
		persistVisitorId: config.privacy?.persistVisitorId ?? true,
		persistence: config.privacy?.persistence ?? "browser",
		crossSubdomainCookie: config.privacy?.crossSubdomainCookie ?? true,
		...(config.privacy?.cookieDomain === undefined
			? undefined
			: { cookieDomain: config.privacy.cookieDomain }),
		requireConsent: config.privacy?.requireConsent ?? false,
		captureUserEmail: config.privacy?.captureUserEmail ?? true,
		respectDoNotTrack: config.privacy?.respectDoNotTrack ?? false,
		sanitizeUrl: config.privacy?.sanitizeUrl,
	}
}

export function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * OTel compares a string entry to the whole request URL, so `"https://api.example.com"`
 * would never match `https://api.example.com/v1/users`. A string is a prefix that
 * ends on a URL boundary, so it does not also match `https://api.example.com.evil.io`.
 */
function urlMatcher(entry: string | RegExp): RegExp {
	if (typeof entry !== "string") return entry
	// A configured trailing slash is part of the prefix; without one, the prefix ends on a boundary.
	return new RegExp(`^${escapeRegExp(entry)}${entry.endsWith("/") ? "" : "(?:[/?#]|$)"}`)
}

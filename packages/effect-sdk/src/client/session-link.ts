import { getSessionId, hasConsent, readSessionSink, recordTraceId, scrubUrl } from "@maple/browser-session"
import { Effect, Layer, String as Str, Tracer } from "effect"
import { noteStandaloneSpan } from "./standalone-session.js"
import { getCurrentUserId } from "./user.js"

/** The path and query of a URL as written: a sanitizer's `/users/:id` or `<id>` is not re-encoded. */
const urlParts = (url: string) => {
	const [, path = "", query = ""] =
		/^(?:[a-z][a-z\d+.-]*:\/\/[^/?#]*)?([^?#]*)(?:\?([^#]*))?/i.exec(url) ?? []
	return { path, query }
}

/**
 * Effect's `HttpClient` writes the request URL onto its span and redacts only cloud signature
 * parameters. The SDK's own spans scrub their URLs as they make them, so only client spans are
 * covered: a host `sanitizeUrl` must run once per value.
 */
const scrubRequestUrls = (span: Tracer.Span): void => {
	const attribute = span.attribute.bind(span)
	// Effect writes `url.full` first. The path and query are cut from its scrubbed form, since a
	// sanitizer that parses the URL throws on a bare path and would leave it as it was.
	let scrubbed: string | undefined
	span.attribute = (key, value) => {
		if (typeof value !== "string") return attribute(key, value)
		if (key === "url.full") {
			scrubbed = scrubUrl(value)
			return attribute(key, scrubbed)
		}
		if (key === "url.path")
			return attribute(key, scrubbed === undefined ? scrubUrl(value) : urlParts(scrubbed).path)
		if (key === "url.query")
			return attribute(
				key,
				scrubbed === undefined
					? Str.replace(/^\?/, "")(scrubUrl(`?${value}`))
					: urlParts(scrubbed).query,
			)
		return attribute(key, value)
	}
}

/**
 * Decorate the OTLP tracer so every span it creates carries `session.id` for
 * the active Maple browser session, and every HTTP client span a scrubbed URL.
 *
 * Two sources, checked per span so init ordering never matters:
 *
 * 1. The sink `@maple-dev/browser` publishes on `globalThis` when a replay
 *    session is active — used when present so the span's trace id also feeds
 *    the replay's trace↔session correlation.
 * 2. Otherwise the shared `sessionStorage`-backed session from
 *    `@maple/browser-session` (bundled into this SDK), so the Effect SDK works
 *    standalone — no `@maple-dev/browser` import required. Both SDKs read and
 *    write the same storage record, so the ids agree when both are present.
 *
 * During SSR neither source resolves and the decorator no-ops. `provideMerge`
 * keeps the base layer's logger/metrics while overriding only the Tracer
 * reference.
 *
 * Shared by the `Otlp.layerJson`-based client `layer` and the buffer-backed
 * client `MapleFlush.make` preset so both link sessions identically.
 */
export const withSessionLink = <ROut, E, RIn>(base: Layer.Layer<ROut, E, RIn>) =>
	Layer.effect(
		Tracer.Tracer,
		Effect.map(Effect.tracer, (inner): Tracer.Tracer =>
			Tracer.make({
				context: inner.context,
				span(options) {
					const span = inner.span(options)
					if (options.kind === "client") scrubRequestUrls(span)
					if (hasConsent()) {
						const sink = readSessionSink()
						if (sink) {
							sink.recordTraceId(span.traceId)
							span.attribute("session.id", sink.sessionId)
						} else {
							const sessionId = getSessionId()
							if (sessionId !== undefined) {
								span.attribute("session.id", sessionId)
								// Feeds the standalone session's ended-row trace ids and
								// detects idle rotation — see standalone-session.ts.
								noteStandaloneSpan(sessionId, span.traceId)
								// Also feed this SDK's bundled shared registry, so spans
								// emitted before the lazily loaded replay engine publishes
								// the sink still land on the engine's ended rows.
								recordTraceId(span.traceId, sessionId)
							}
						}
						// Stamp the signed-in end-user (once `identify()` has run) so
						// traces are user-attributable, not just session-grouped.
						// `user.id` is standard OTel semconv, used verbatim.
						const userId = getCurrentUserId()
						if (userId !== undefined) span.attribute("user.id", userId)
					}
					return span
				},
			}),
		),
	).pipe(Layer.provideMerge(base))

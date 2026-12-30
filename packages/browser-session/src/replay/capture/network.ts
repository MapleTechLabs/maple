import { type Emit, safeEmit } from "../../capture/shared"
import { activeTraceId } from "../../events/trace-id"
import { withStartedTraceId } from "../../events/with-started-trace-id"
import { patchMethod } from "../../capture/patch"
import { currentConsentGrant } from "../../identity/consent"
import type { NetworkBodyOptions } from "../../platform/transport"
import { truncateText } from "../../platform/text"

/** Only text is worth keeping; a body that is an image or a stream is not read. */
const TEXT_CONTENT = /^(text\/|application\/(json|xml|x-www-form-urlencoded|[\w.+-]+\+(json|xml)))/i
/** Text, but never finished: reading a clone would hold the connection open after the app cancels. */
const STREAMING_CONTENT = /^text\/event-stream/i
/** A slow body is given up on rather than kept in memory for as long as it trickles. */
const BODY_READ_TIMEOUT_MS = 5_000

const isReadableText = (contentType: string): boolean =>
	TEXT_CONTENT.test(contentType) && !STREAMING_CONTENT.test(contentType)

/** Patterns match the full URL, as documented: a relative `fetch("/api")` is resolved against the page. */
const absoluteUrl = (url: string): string => {
	try {
		return new URL(url, location.href).href
	} catch {
		return url
	}
}

const matchesUrl = (url: string, patterns: ReadonlyArray<string | RegExp>): boolean =>
	patterns.some((pattern) => {
		if (typeof pattern === "string") return url.includes(pattern)
		// Plain-JS config can hand us anything; a bad entry must not throw inside the host's fetch.
		if (!(pattern instanceof RegExp)) return false
		// A `g`/`y` regex is stateful: `test` advances `lastIndex`, so reset it first.
		pattern.lastIndex = 0
		return pattern.test(url)
	})

/**
 * JSON keys and form fields whose values are credentials whatever the app
 * calls them: tokens, secrets, passwords, API keys, cookies, auth headers.
 */
const CREDENTIAL_KEY =
	/token|secret|pass(word|wd|phrase|code)|(^|[-_])(pwd|pass)([-_]|$)|authori[sz]ation|(^|[-_])auth([-_]|$)|api[-_]?key|cookie|credential|private[-_]?key|access[-_]?key|(^|[-_])(otp|cvv|cvc|ssn)([-_]|$)|card[-_]?number/i
/** A JSON member: a string key and its string (possibly cut off) or bare value. */
const JSON_MEMBER = /"((?:[^"\\]|\\.)*)"(\s*:\s*)("(?:[^"\\]|\\.)*"?|[^\s,}\]"{[]+)/g
/** A form field: `key=value`, at the start or after `&`. */
const FORM_FIELD = /(^|&)([^=&]*)=([^&]*)/g
const REDACTED = "[REDACTED]"

/**
 * Blank the values of credential-looking keys in a JSON or form body. Works on
 * a prefix too: a body cut mid-value still loses the value.
 */
function redactCredentials(body: string): string {
	return redactJson(body) ?? redactText(body)
}

/** The text passes: JSON members and form fields, on a whole body or one string value. */
function redactText(body: string): string {
	return body
		.replace(JSON_MEMBER, (member, key: string, colon: string) =>
			CREDENTIAL_KEY.test(key) ? `"${key}"${colon}"${REDACTED}"` : member,
		)
		.replace(FORM_FIELD, (field, lead: string, key: string) =>
			CREDENTIAL_KEY.test(safeDecode(key)) ? `${lead}${key}=${REDACTED}` : field,
		)
}

/**
 * A whole JSON body, walked: a credential key loses its value even when that
 * value is an object or array, which the member regex cannot see into.
 */
function redactJson(body: string): string | undefined {
	// Past this the regex pass is cheaper than a parse and re-serialize on the main thread.
	if (body.length > 1024 * 1024) return undefined
	const start = body.trimStart()[0]
	if (start !== "{" && start !== "[") return undefined
	try {
		return JSON.stringify(
			// A string value can itself carry `pass=…` or embedded JSON, so it gets the text passes.
			JSON.parse(body, (key, value: unknown) =>
				key !== "" && CREDENTIAL_KEY.test(key)
					? REDACTED
					: typeof value === "string"
						? redactText(value)
						: value,
			),
		)
	} catch {
		return undefined
	}
}

function safeDecode(text: string): string {
	try {
		return decodeURIComponent(text.replace(/\+/g, " "))
	} catch {
		return text
	}
}

const cut = (text: string, maxLength: number): string => truncateText(redactCredentials(text), maxLength, "…")

/** What a live network capture reports to; undefined once it is torn down. */
interface NetworkHooks {
	readonly record: (
		url: string,
		method: string,
		status: number,
		start: number,
		traceId: string | undefined,
		error?: string,
		extra?: Record<string, string>,
		end?: number,
	) => void
	readonly wantsBody: (url: string) => boolean
	readonly bodyAttrs: (request: string | undefined, response: string | undefined) => Record<string, string>
	readonly maxLength: number
}

/**
 * Capture fetch + XHR requests as session events, tagged with the active trace
 * id so each request links to its backend trace. `ignoreUrl` skips Maple's own
 * ingest endpoints (otherwise capturing the session-events POST would loop).
 * `bodies`, when set, keeps text request/response bodies of the URLs it lists,
 * with credential-looking values blanked.
 *
 * Teardown leaves a wrapper something else installed on top of in place, inert
 * (see `patchMethod`), so an app's own interceptor keeps working.
 */
export function installNetworkCapture(
	emit: Emit,
	ignoreUrl: (url: string) => boolean,
	bodies?: NetworkBodyOptions,
): () => void {
	const hooks: NetworkHooks = {
		wantsBody: (url) => bodies !== undefined && matchesUrl(absoluteUrl(url), bodies.urls),
		bodyAttrs: (request, response) => ({
			...(request && bodies?.requestBodies !== false
				? { "request.body": cut(request, bodies?.maxLength ?? 0) }
				: undefined),
			...(response && bodies ? { "response.body": cut(response, bodies.maxLength) } : undefined),
		}),
		maxLength: bodies?.maxLength ?? 0,
		record: (url, method, status, start, traceId, error, extra, end = performance.now()) => {
			if (ignoreUrl(url)) return
			const attrs = { ...extra, ...(error ? { error } : undefined) }
			safeEmit(emit, {
				type: "network",
				net: { method, url, status, durationMs: Math.round(end - start) },
				traceId,
				...(Object.keys(attrs).length > 0 ? { attrs } : undefined),
			})
		},
	}
	if (typeof window === "undefined") return () => {}
	const uninstall: Array<() => void> = []
	if (typeof window.fetch === "function") uninstall.push(patchMethod(window, "fetch", hooks, wrapFetch))
	const XHR = window.XMLHttpRequest
	if (XHR != null && typeof XHR.prototype.open === "function" && typeof XHR.prototype.send === "function") {
		uninstall.push(patchMethod(XHR.prototype, "open", hooks, wrapXhrOpen))
		uninstall.push(patchMethod(XHR.prototype, "send", hooks, wrapXhrSend))
	}
	return () => {
		for (const off of uninstall) off()
	}
}

/**
 * The capture a request starts under, given back only while it is still the same one: a request
 * that outlives it (consent withdrawn, session rotated) must not be recorded into the next.
 */
function startedUnder(
	live: NetworkHooks,
	hooks: () => NetworkHooks | undefined,
): () => NetworkHooks | undefined {
	const grant = currentConsentGrant()
	return () =>
		grant !== undefined && grant === currentConsentGrant() && hooks() === live ? live : undefined
}

function wrapFetch(original: typeof fetch, hooks: () => NetworkHooks | undefined): typeof fetch {
	return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const live = hooks()
		if (!live) return original(input, init)
		// Capture only observes: whatever it throws is dropped, so the app's fetch
		// resolves or rejects exactly as the real one did.
		const request = quietly(() => ({
			url: requestUrl(input),
			method: requestMethod(input, init),
			traceId: activeTraceId(),
		}))
		if (!request) return original(input, init)
		const { url, method } = request
		const current = startedUnder(live, hooks)
		const start = performance.now()
		let traceId = request.traceId
		let res: Response
		try {
			// Synchronous up to here, so a fetch instrumentation wrapped inside
			// this one starts its span within the slot.
			const call = withStartedTraceId(() => original(input, init))
			traceId = call.traceId ?? traceId
			res = await call.result
		} catch (error) {
			quietly(() => current()?.record(url, method, 0, start, traceId, String(error)))
			throw error
		}
		quietly(() => recordResponse(current, res, url, method, start, traceId, init))
		return res
	}
}

/** Run a piece of capture bookkeeping, giving `undefined` if it throws. */
function quietly<T>(fn: () => T): T | undefined {
	try {
		return fn()
	} catch {
		return undefined
	}
}

function recordResponse(
	current: () => NetworkHooks | undefined,
	res: Response,
	url: string,
	method: string,
	start: number,
	traceId: string | undefined,
	init: RequestInit | undefined,
): void {
	const live = current()
	if (!live) return
	if (!live.wantsBody(url)) {
		live.record(url, method, res.status, start, traceId)
		return
	}
	// Read a clone in the background: the app gets its response untouched and unwaited.
	const requestBody = typeof init?.body === "string" ? init.body : undefined
	const done = performance.now()
	const contentType = res.headers.get("content-type") ?? ""
	void (isReadableText(contentType) ? readPrefix(res.clone(), live.maxLength) : Promise.resolve(undefined))
		.catch(() => undefined)
		.then((responseBody) =>
			current()?.record(
				url,
				method,
				res.status,
				start,
				traceId,
				undefined,
				live.bodyAttrs(requestBody, responseBody),
				done,
			),
		)
		// Nothing awaits this chain: a throw here would be an unhandled rejection in the app.
		.catch(() => undefined)
}

// XMLHttpRequest: `open` captures method and url, `send` times and observes.
function wrapXhrOpen(
	original: XMLHttpRequest["open"],
	hooks: () => NetworkHooks | undefined,
): XMLHttpRequest["open"] {
	return function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
		const call = (): void => original.apply(this, [method, url, ...rest] as never)
		const meta = xhrMeta(this)
		let before = meta.opened
		let own = before
		let restore = meta.reopen?.()
		const live = hooks()
		const open = (): void => {
			try {
				call()
			} catch (error) {
				// Refused arguments leave the request before them as it was, so its capture stays too.
				// Unless converting them opened another request, which has its own.
				if (meta.opened === own && meta.reopen === undefined) {
					meta.opened = before
					restore?.()
				}
				throw error
			}
		}
		if (!live) return open()
		const opened: OpenedXhr = {
			method: String(method).toUpperCase(),
			// `String`, as the native method coerces: `null` or an object with its own `toString` are valid.
			url: String(url),
			traceId: undefined,
			current: startedUnder(live, hooks),
		}
		// Reading the URL may have opened another request, which this one now replaces.
		if (meta.opened !== before) {
			before = meta.opened
			restore = undefined
		}
		meta.opened = opened
		own = opened
		// Some XHR instrumentations start their span in `open`, not `send`.
		const started = withStartedTraceId(open)
		opened.traceId = started.traceId
		return started.result
	}
}

function wrapXhrSend(original: XMLHttpRequest["send"]): XMLHttpRequest["send"] {
	return function (this: XMLHttpRequest, ...args: unknown[]) {
		const meta = xhrMeta(this)
		// Already in flight: the native method refuses a second `send`.
		if (meta.reopen) return original.apply(this, args as never)
		// Used once: an `open` made while capture was off leaves nothing here, so neither its URL
		// nor its body can be recorded as the request before it.
		const opened = meta.opened
		meta.opened = undefined
		const live = opened?.current()
		if (!opened || !live) return original.apply(this, args as never)
		const start = performance.now()
		let traceId = opened.traceId ?? quietly(activeTraceId)
		const { url, method, current } = opened
		const requestBody = typeof args[0] === "string" ? args[0] : undefined
		const detach = (): void => {
			this.removeEventListener("loadend", onLoadEnd)
			// A request that replaced this one has its own.
			if (meta.reopen === reopen) meta.reopen = undefined
		}
		const onLoadEnd = (): void => {
			// The `loadend` of the request this one replaced, from inside its own handlers.
			if (this.readyState < XHR_DONE) return
			detach()
			// A throw from a listener is an uncaught error on the app's page.
			quietly(() => {
				const extra = live.wantsBody(url)
					? live.bodyAttrs(requestBody, xhrResponseText(this))
					: undefined
				current()?.record(url, method, this.status, start, traceId, undefined, extra)
			})
		}
		// Reopened for another request: one already done is recorded while its response is still here,
		// one still running was dropped by the browser.
		const attach = (): void => {
			meta.reopen = reopen
			this.addEventListener("loadend", onLoadEnd)
		}
		const reopen = (): (() => void) | undefined => {
			if (this.readyState === XHR_DONE) {
				onLoadEnd()
				return undefined
			}
			detach()
			return attach
		}
		attach()
		try {
			const call = withStartedTraceId(() => original.apply(this, args as never))
			traceId = call.traceId ?? traceId
			return call.result
		} catch (error) {
			// Reading the body can run page code that opens another request on this object.
			const replaced = meta.reopen !== reopen
			// Nothing was sent, or a synchronous request failed: no `loadend` follows.
			detach()
			// A body that cannot be converted leaves the request open, and a second `send` may follow.
			if (!replaced && this.readyState === XHR_OPENED) meta.opened ??= opened
			throw error
		}
	}
}

/**
 * Up to `maxLength` characters of a response body (one more, so `cut` marks it
 * cut), then the stream is cancelled: a large payload is never read in full.
 */
async function readPrefix(response: Response, maxLength: number): Promise<string | undefined> {
	const reader = response.body?.getReader()
	if (!reader) return undefined
	const decoder = new TextDecoder()
	let text = ""
	const deadline = Date.now() + BODY_READ_TIMEOUT_MS
	while (text.length <= maxLength) {
		const remaining = deadline - Date.now()
		const chunk = remaining > 0 ? await readWithin(reader, remaining) : undefined
		if (!chunk) {
			// Timed out: keep what arrived and release the connection.
			void reader.cancel().catch(() => {})
			return text || undefined
		}
		if (chunk.done) return text + decoder.decode()
		text += decoder.decode(chunk.value, { stream: true })
	}
	void reader.cancel().catch(() => {})
	return text
}

/** One read, or `undefined` if nothing arrives within `ms`. */
function readWithin(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	ms: number,
): Promise<ReadableStreamReadResult<Uint8Array> | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined
	const timeout = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => resolve(undefined), ms)
	})
	return Promise.race([reader.read(), timeout]).finally(() => clearTimeout(timer))
}

/** A text or JSON XHR response, as text; the browser already holds it, so this only slices. */
function xhrResponseText(xhr: XMLHttpRequest): string | undefined {
	if (!isReadableText(xhr.getResponseHeader("content-type") ?? "")) return undefined
	if (xhr.responseType === "" || xhr.responseType === "text") return xhr.responseText
	if (xhr.responseType === "json") {
		try {
			return JSON.stringify(xhr.response)
		} catch {
			return undefined
		}
	}
	return undefined
}

/** `XMLHttpRequest.OPENED` and `XMLHttpRequest.DONE`. */
const XHR_OPENED = 1
const XHR_DONE = 4

/** What `open` saw, for the `send` that follows it. */
interface OpenedXhr {
	readonly method: string
	readonly url: string
	traceId: string | undefined
	readonly current: () => NetworkHooks | undefined
}

interface XhrMeta {
	/** Settles the request in flight on this xhr; unset once it has settled. */
	reopen?: (() => (() => void) | undefined) | undefined
	opened?: OpenedXhr | undefined
}

/** Kept beside the request, not on it: two SDKs on one page each bundle this file and wrap one XHR. */
const xhrMetas = new WeakMap<XMLHttpRequest, XhrMeta>()

const xhrMeta = (xhr: XMLHttpRequest): XhrMeta => {
	const known = xhrMetas.get(xhr)
	if (known) return known
	const fresh: XhrMeta = {}
	xhrMetas.set(xhr, fresh)
	return fresh
}

/** What `fetch` takes besides a string: a `Request`, or anything it stringifies (a `URL`, a `Location`). */
interface FetchInputLike {
	readonly url?: string
	toString(): string
}

/** True for a `Request` from any realm; `instanceof` misses one made in another frame. */
const isRequest = (input: FetchInputLike): boolean =>
	Object.prototype.toString.call(input) === "[object Request]"

function requestUrl(input: string | FetchInputLike): string {
	if (typeof input === "string") return input
	// Only a `Request` carries its URL in `url`. Anything else is read by `toString`, as `fetch`
	// reads it: a `Location` has no `url`, and one added to a `URL` is not the request's.
	return isRequest(input) ? (input.url ?? input.toString()) : input.toString()
}

function requestMethod(input: RequestInfo | URL, init?: RequestInit): string {
	const m = init?.method ?? (typeof input === "object" && "method" in input ? input.method : undefined)
	return (m ?? "GET").toUpperCase()
}

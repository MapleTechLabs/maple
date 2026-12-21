import { encodeJson } from "./json"
import { Config, Effect, Option, Result, String as Str } from "effect"

export const DEFAULT_LOCAL_HOST = "127.0.0.1"
export const DEFAULT_LOCAL_PORT = 4318

/** Public origin of the deployed local-mode dashboard SPA. Overridable
 *  (`MAPLE_LOCAL_UI_URL`) for testing against another build of it. */
export const DEFAULT_REMOTE_UI_URL = "https://local.maple.dev"

/** An unset or unreadable env var reads as `undefined`; never fails. */
export const optionalEnvString = (key: string): Effect.Effect<string | undefined> =>
	Config.String(key).pipe(
		Config.option,
		Effect.map(Option.getOrUndefined),
		Effect.orElseSucceed(() => undefined),
	)

/** The dashboard origin `maple start` and the embedded runtime trust and advertise, not yet validated. */
export const configuredLocalUiUrl: Effect.Effect<string> = Effect.map(
	optionalEnvString("MAPLE_LOCAL_UI_URL"),
	(raw) =>
		Option.getOrUndefined(Option.map(Option.fromUndefinedOr(raw), Str.trim)) || DEFAULT_REMOTE_UI_URL,
)

/** Bun expects bare IPv6 listener addresses, while users commonly copy the
 * bracketed form used in URLs. Accept either form at the CLI boundary. */
export const normalizeHost = (host: string): string => {
	const trimmed = Str.trim(host)
	return Str.startsWith("[")(trimmed) && Str.endsWith("]")(trimmed) ? Str.slice(1, -1)(trimmed) : trimmed
}

/** Validate a bare listener/advertise host before it reaches URL construction
 * or Bun.serve. Schemes, ports, paths, and whitespace are intentionally not
 * accepted here; those belong to complete URLs, not host arguments. */
export const validateHost = (host: string): string => {
	const normalized = normalizeHost(host)
	if (!normalized) throw new Error("expected a non-empty hostname or IP address")
	if (/[\s/?#@]/.test(normalized)) {
		throw new Error("expected a bare hostname or IP address without a scheme, port, or path")
	}
	if (!URL.canParse(serverUrl(normalized, 80))) {
		throw new Error(`invalid hostname or IP address ${encodeJson(host)}`)
	}
	return normalized
}

export const resolveBindHost = (environmentValue: string | undefined): string =>
	normalizeHost(environmentValue || DEFAULT_LOCAL_HOST) || DEFAULT_LOCAL_HOST

/** The bind host from `MAPLE_LOCAL_BIND_HOST`, else 127.0.0.1. */
export const configuredBindHost: Effect.Effect<string> = Effect.map(
	optionalEnvString("MAPLE_LOCAL_BIND_HOST"),
	resolveBindHost,
)

/** {@link configuredBindHost} read synchronously, for flag defaults built at module load. */
export const defaultBindHost = (): string => Effect.runSync(configuredBindHost)

/** Wildcard bind addresses are not connection targets. Use their matching
 * loopback address for same-machine clients and readiness probes. */
export const connectionHostForBindHost = (host: string): string => {
	const normalized = normalizeHost(host)
	return normalized === "0.0.0.0" ? "127.0.0.1" : normalized === "::" ? "::1" : normalized
}

/** Browser URL hostnames that resolve to the browser machine itself. */
export const isLoopbackHostname = (hostname: string): boolean => {
	const normalized = Str.toLowerCase(hostname)
	return (
		normalized === "localhost" ||
		Str.endsWith(".localhost")(normalized) ||
		normalized === "127.0.0.1" ||
		normalized === "::1" ||
		normalized === "[::1]"
	)
}

/** An https server on another machine: the only kind an auth proxy can sit in front of. */
export const isRemoteHttps = (localUrl: string): boolean =>
	URL.canParse(localUrl) &&
	new URL(localUrl).protocol === "https:" &&
	!isLoopbackHostname(new URL(localUrl).hostname)

export const resolveAdvertiseHost = (
	flagValue: string | undefined,
	environmentValue: string | undefined,
	bindHost: string,
): string => {
	const flagHost = normalizeHost(flagValue ?? "")
	const environmentHost = normalizeHost(environmentValue ?? "")
	return flagHost || environmentHost || connectionHostForBindHost(bindHost)
}

const urlHost = (host: string): string =>
	Str.includes(":")(host) && !(Str.startsWith("[")(host) && Str.endsWith("]")(host)) ? `[${host}]` : host

export const serverUrl = (host: string, port: number): string => `http://${urlHost(host)}:${port}`

export const serverProbeUrl = (host: string, port: number): string =>
	serverUrl(connectionHostForBindHost(host), port)

export const defaultLocalUrl = (environmentHost: string | undefined): string =>
	serverProbeUrl(resolveBindHost(environmentHost), DEFAULT_LOCAL_PORT)

/** The local server URL clients use: `MAPLE_LOCAL_URL`, else the default for the bind host. */
export const configuredLocalUrl: Effect.Effect<string> = Effect.gen(function* () {
	const configured = yield* optionalEnvString("MAPLE_LOCAL_URL")
	if (configured !== undefined) return configured
	const bindHost = yield* optionalEnvString("MAPLE_LOCAL_BIND_HOST")
	return defaultLocalUrl(bindHost)
})

/** Canonical URL hostname, including brackets for IPv6 to match URL.hostname. */
export const canonicalUrlHostname = (host: string): string => new URL(serverUrl(host, 80)).hostname

const parseHostedUiUrl = (baseUrl: string): URL => {
	const parsed = Result.try(() => new URL(baseUrl))
	if (Result.isFailure(parsed)) {
		throw new Error(`invalid hosted UI URL ${encodeJson(baseUrl)}: expected an absolute HTTP(S) URL`)
	}
	const url = parsed.success
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error(`invalid hosted UI URL ${encodeJson(baseUrl)}: expected an absolute HTTP(S) URL`)
	}
	return url
}

export const hostedDashboardUrl = (baseUrl: string, port: number): string => {
	const url = parseHostedUiUrl(baseUrl)
	url.searchParams.set("port", String(port))
	url.searchParams.set("maple-local-api", "loopback")
	return url.toString()
}

export const hostedUiOrigin = (baseUrl: string): string => parseHostedUiUrl(baseUrl).origin

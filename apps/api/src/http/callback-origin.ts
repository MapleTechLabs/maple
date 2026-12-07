import { Array as Arr, Option, String as Str } from "effect"
import { isProductAppOrigin } from "@maple/backend/platform/app-origins"
import type { Products } from "@maple/domain/product"

const parseUrl = (url: string): Option.Option<URL> => Option.liftThrowable(() => new URL(url))()

const IPV4_LOOPBACK_PATTERN =
	/^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/

const isLocalHostname = (hostname: string) =>
	hostname === "localhost" ||
	Str.endsWith(".localhost")(hostname) ||
	IPV4_LOOPBACK_PATTERN.test(hostname) ||
	hostname === "[::1]"

/** The deploy's own origins, from Env; never from request headers. */
export interface CallbackOriginConfig {
	readonly MAPLE_APP_BASE_URL: string
	readonly MAPLE_API_BASE_URL: string
	/** `production`, `pr-<n>` or `development`. */
	readonly MAPLE_ENVIRONMENT: string
	/** Products besides Maple; each one's app origin is trusted like Maple's. */
	readonly products: Products
}

/**
 * Whether an origin may be used as a trusted Maple redirect or OAuth callback origin.
 * Only an explicit allow list passes:
 *
 *   - the configured app and API origins (scheme, host and port all match);
 *   - each configured product's app origin (`MAPLE_PRODUCTS`), exactly;
 *   - on a PR preview (`pr-<n>`), that PR's own `app-pr-<n>` / `api-pr-<n>.maple.dev`;
 *   - in development with a local app origin, local hosts (`*.localhost`, loopback).
 */
export const isTrustedCallbackOrigin = (origin: string, config: CallbackOriginConfig): boolean => {
	const parsed = parseUrl(origin)
	if (Option.isNone(parsed)) return false
	const candidate = parsed.value
	if (candidate.protocol !== "https:" && candidate.protocol !== "http:") return false
	const configured = Arr.flatMap([config.MAPLE_APP_BASE_URL, config.MAPLE_API_BASE_URL], (url) =>
		Option.toArray(parseUrl(url)),
	)
	if (Arr.some(configured, (url) => url.origin === candidate.origin)) return true
	if (isProductAppOrigin(candidate.origin, config)) return true
	const pr = /^pr-(\d+)$/.exec(config.MAPLE_ENVIRONMENT)
	if (pr !== null) {
		return [`https://app-pr-${pr[1]}.maple.dev`, `https://api-pr-${pr[1]}.maple.dev`].includes(
			candidate.origin,
		)
	}
	const appIsLocal = Arr.some(configured, (url) => isLocalHostname(url.hostname))
	return (
		config.MAPLE_ENVIRONMENT === "development" &&
		appIsLocal &&
		isLocalHostname(Str.toLowerCase(candidate.hostname))
	)
}

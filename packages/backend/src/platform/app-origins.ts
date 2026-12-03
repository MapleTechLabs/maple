/**
 * The dashboards one deploy serves: the Maple app (`MAPLE_APP_BASE_URL`) and, where it runs, the
 * Safesight app (`MAPLE_SAFESIGHT_APP_BASE_URL`). Both are the same web build over the same API;
 * an org's brand decides which one its links open (`OrgBrandService`).
 */
import type { BrandId } from "@maple/domain/brand"
import { httpOriginOf } from "@maple/domain/http-origin"
import { Context, Option, String as Str } from "effect"

export interface AppOriginsConfig {
	readonly MAPLE_APP_BASE_URL: string
	readonly MAPLE_SAFESIGHT_APP_BASE_URL: Option.Option<string>
	/** `production`, `pr-<n>` or `development`. */
	readonly MAPLE_ENVIRONMENT: string
}

const PR_ENVIRONMENT = /^pr-(\d+)$/

/** Safesight's origins on this deploy: the configured app, and on a PR preview that PR's own host. */
export const safesightAppOrigins = (config: AppOriginsConfig): ReadonlyArray<string> => {
	const pr = PR_ENVIRONMENT.exec(config.MAPLE_ENVIRONMENT)
	return [
		...Option.toArray(Option.flatMap(config.MAPLE_SAFESIGHT_APP_BASE_URL, httpOriginOf)),
		...(pr === null ? [] : [`https://app-pr-${pr[1]}.safesight.dev`]),
	]
}

/** Whether `origin` is exactly one of {@link safesightAppOrigins} (scheme, host and port). */
export const isSafesightAppOrigin = (origin: string, config: AppOriginsConfig): boolean =>
	Option.match(httpOriginOf(origin), {
		onNone: () => false,
		onSome: (parsed) => safesightAppOrigins(config).includes(parsed),
	})

/** The app a browser request came from, by its `Origin` header: Safesight only on an exact match. */
export const brandOfRequestOrigin = (origin: string | undefined, config: AppOriginsConfig): BrandId =>
	origin !== undefined && isSafesightAppOrigin(origin, config) ? "safesight" : "maple"

const withoutTrailingSlash = Str.replace(/\/+$/, "")

/** The dashboard base URL links for a brand go to; Safesight falls back to Maple where it has none. */
export const appBaseUrlOf = (config: AppOriginsConfig, brand: BrandId): string =>
	withoutTrailingSlash(
		brand === "safesight"
			? Option.getOrElse(config.MAPLE_SAFESIGHT_APP_BASE_URL, () => config.MAPLE_APP_BASE_URL)
			: config.MAPLE_APP_BASE_URL,
	)

/**
 * A link built on one dashboard moved onto another: `url` keeps its path and query when it starts
 * with `fromBase`; anything else (another host, a lookalike prefix) is left as it is.
 */
export const rebaseAppUrl = (url: string, fromBase: string, toBase: string): string => {
	const from = withoutTrailingSlash(fromBase)
	const to = withoutTrailingSlash(toBase)
	if (from === to || !Str.startsWith(from)(url)) return url
	const rest = Str.slice(from.length)(url)
	return rest === "" || /^[/?#]/.test(rest) ? `${to}${rest}` : url
}

/**
 * Marks an OAuth state minted for a flow started in the Safesight app. The provider callback
 * carries no session, only the state, so this is how it knows which dashboard to send the user
 * back to. It only ever picks between the deploy's own dashboards, so a forged marker gains nothing.
 */
export const SAFESIGHT_OAUTH_STATE_PREFIX = "ss."

/** The prefix a new OAuth state gets; set around a connect flow started from the Safesight app. */
export class OAuthStatePrefix extends Context.Reference<string>("@maple/backend/platform/OAuthStatePrefix", {
	defaultValue: () => "",
}) {}

/** The dashboard a provider callback hands its result to, chosen by the state's marker. */
export const callbackDashboardBaseUrl = (config: AppOriginsConfig, state: string | null): string =>
	appBaseUrlOf(
		config,
		state !== null && Str.startsWith(SAFESIGHT_OAUTH_STATE_PREFIX)(state) ? "safesight" : "maple",
	)

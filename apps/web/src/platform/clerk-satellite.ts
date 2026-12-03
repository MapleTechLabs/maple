/**
 * Maple and Safesight share one Clerk instance. The Maple app is the primary domain, where people
 * sign in; the Safesight app (`app.safesight.dev`) is a satellite that sends them there and gets
 * the session back. Previews run the development instance, which has no satellite, so a Safesight
 * preview signs in on its own host.
 */
import { BRANDS, type Brand } from "@maple/domain/brand"
import { httpOriginOf, parseUrl } from "@maple/domain/http-origin"
import { validateInternalRedirect } from "@maple/ui/lib/sanitizers"
import { Array as Arr, Option, String as Str } from "effect"
import { BRAND } from "./brand"

const decodeBase64 = Option.liftThrowable((raw: string) => atob(raw))

/** The Frontend API host a publishable key names (`pk_live_<base64("clerk.maple.dev$")>`). */
export const frontendApiOf = (publishableKey: string): Option.Option<string> =>
	Option.map(decodeBase64(Arr.join(Str.split("_")(publishableKey).slice(2), "_")), (decoded) =>
		Str.replace(/\$$/, "")(decoded),
	)

/**
 * Clerk's default redirect allow-list (the current origin, the instance's root domain and its
 * subdomains, and the account portal on a development key) plus `extra`. Passing the option
 * replaces the default, so it is rebuilt here rather than narrowed by accident.
 */
export const allowedRedirectOrigins = (
	publishableKey: string,
	currentOrigin: string,
	extra: ReadonlyArray<string>,
): ReadonlyArray<string> => {
	const defaults = Option.match(frontendApiOf(publishableKey), {
		onNone: () => [],
		onSome: (frontendApi) => {
			const root = Str.replace("clerk.", "")(frontendApi)
			return [
				`https://${root}`,
				`https://*.${root}`,
				...(Str.startsWith("pk_test_")(publishableKey) ? [`https://${frontendApi}`] : []),
			]
		},
	})
	return Arr.dedupe([currentOrigin, ...defaults, ...extra])
}

/** Whether a sign-in's `redirect_url` sends the user back to the Safesight app (origin match only). */
export const redirectsToSafesight = (redirectUrl: string | null, safesightAppUrl: string): boolean => {
	if (redirectUrl === null) return false
	const target = httpOriginOf(redirectUrl)
	const safesight = httpOriginOf(safesightAppUrl)
	return Option.isSome(target) && Option.isSome(safesight) && target.value === safesight.value
}

/**
 * Where sign-in may send someone: a same-origin path, or on the Maple build a URL on the exact
 * Safesight app origin it is configured with (the satellite's way back). Anything else is none.
 */
export const postSignInTarget = (raw: string | null | undefined, safesightAppUrl: string): string | null => {
	const internal = validateInternalRedirect(raw)
	if (internal !== null || raw === null || raw === undefined) return internal
	const safesight = httpOriginOf(safesightAppUrl)
	return Option.match(parseUrl(raw), {
		onNone: () => null,
		onSome: (url) =>
			Option.isSome(safesight) &&
			url.origin === safesight.value &&
			url.username === "" &&
			url.password === ""
				? url.href
				: null,
	})
}

/** {@link postSignInTarget} against this build's configured Safesight app. */
export const signInTarget = (raw: string | null | undefined): string | null =>
	postSignInTarget(raw, import.meta.env.VITE_SAFESIGHT_APP_URL ?? "")

/**
 * On a satellite build, the primary's sign-in or sign-up page with the way back here: a satellite
 * never mounts the card itself. None on any other build.
 */
export const satelliteAuthUrl = (
	page: "sign-in" | "sign-up",
	config: {
		readonly satelliteDomain: string
		readonly signInUrl: string
		readonly signUpUrl: string
		readonly currentOrigin: string
	},
	redirectUrl: string | null | undefined,
): Option.Option<string> => {
	if (config.satelliteDomain === "") return Option.none()
	const back = `${config.currentOrigin}${validateInternalRedirect(redirectUrl) ?? "/"}`
	const primary = page === "sign-in" ? config.signInUrl : config.signUpUrl
	return Option.map(parseUrl(primary), (url) => {
		url.searchParams.set("redirect_url", back)
		return url.href
	})
}

/** {@link satelliteAuthUrl} for this build and page load. */
export const thisSatelliteAuthUrl = (page: "sign-in" | "sign-up", redirectUrl: string | null | undefined) =>
	satelliteAuthUrl(
		page,
		{
			satelliteDomain: Str.trim(import.meta.env.VITE_CLERK_SATELLITE_DOMAIN ?? ""),
			signInUrl: Str.trim(import.meta.env.VITE_CLERK_SIGN_IN_URL ?? ""),
			signUpUrl: Str.trim(import.meta.env.VITE_CLERK_SIGN_UP_URL ?? ""),
			currentOrigin: typeof location === "undefined" ? "" : location.origin,
		},
		redirectUrl,
	)

export interface ClerkDomainConfig {
	readonly publishableKey: string
	readonly currentOrigin: string
	/** Set on a satellite build: the satellite's root domain (`safesight.dev`). */
	readonly satelliteDomain: string
	/** The primary's sign-in page, where a satellite sends people. */
	readonly signInUrl: string
	/** On the Maple build: the Safesight app sign-in may return to. */
	readonly safesightAppUrl: string
}

/** The `clerk.load` options for this build's place in the satellite pair; none on its own. */
export const clerkDomainOptions = (config: ClerkDomainConfig): Readonly<Record<string, unknown>> => {
	if (config.satelliteDomain !== "") {
		const back = new URLSearchParams({ redirect_url: config.currentOrigin }).toString()
		return {
			isSatellite: true,
			domain: config.satelliteDomain,
			// Signed out on the primary, then offered the way back here.
			afterSignOutUrl: `${config.signInUrl}?${back}`,
		}
	}
	return Option.match(httpOriginOf(config.safesightAppUrl), {
		onNone: () => ({}),
		onSome: (safesight) => ({
			allowedRedirectOrigins: allowedRedirectOrigins(config.publishableKey, config.currentOrigin, [
				safesight,
			]),
		}),
	})
}

/** The signed-out account screens: only these may wear another product's brand. */
const isAccountPath = (pathname: string): boolean => /^\/sign-(in|up)(\/|$)/.test(pathname)

/**
 * The brand the signed-out screens wear. The Maple app's sign-in is also Safesight's (it is the
 * satellite's primary), so when sign-in will send the user back to Safesight it looks like Safesight.
 * Any other page keeps the build's brand, whatever its query says.
 */
export const accountBrandFor = (
	build: Brand,
	location: Readonly<{ pathname: string; search: string }>,
	safesightAppUrl: string,
): Brand =>
	build.id === "maple" &&
	isAccountPath(location.pathname) &&
	redirectsToSafesight(new URLSearchParams(location.search).get("redirect_url"), safesightAppUrl)
		? BRANDS.safesight
		: build

/** {@link accountBrandFor} for this page load. A satellite reaches the sign-in page by a full navigation. */
export const ACCOUNT_BRAND: Brand = accountBrandFor(
	BRAND,
	typeof location === "undefined" ? { pathname: "", search: "" } : location,
	import.meta.env.VITE_SAFESIGHT_APP_URL ?? "",
)

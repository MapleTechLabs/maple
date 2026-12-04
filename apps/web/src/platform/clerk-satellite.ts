import { Option, String as Str } from "effect"

/**
 * A dashboard built for another app's own domain runs as an auth satellite: sessions come from the
 * primary (Maple's sign-in), which it hands sign-in and sign-up to. Set only by build env.
 */
export interface ClerkSatellite {
	/** The satellite domain registered with the auth provider; its Frontend API is `clerk.<domain>`. */
	readonly domain: string
	/** The primary's sign-in and sign-up pages, absolute. */
	readonly signInUrl: string
	readonly signUpUrl: string
}

export interface SatelliteEnv {
	readonly VITE_CLERK_SATELLITE_DOMAIN?: string | undefined
	readonly VITE_CLERK_SIGN_IN_URL?: string | undefined
	readonly VITE_CLERK_SIGN_UP_URL?: string | undefined
}

const httpsUrl = (raw: string | undefined): Option.Option<string> =>
	Option.liftThrowable(() => new URL(Str.trim(raw ?? "")))().pipe(
		Option.filter((url) => url.protocol === "https:" || url.hostname === "localhost"),
		Option.map((url) => url.href),
	)

/** A bare host (`other.dev`): no scheme, path or port. */
const hostOf = (raw: string | undefined): Option.Option<string> =>
	Option.filter(Option.some(Str.toLowerCase(Str.trim(raw ?? ""))), (host) =>
		/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host),
	)

/** The satellite this build is, when its domain and the primary's absolute pages are all set. */
export const satelliteOf = (env: SatelliteEnv): Option.Option<ClerkSatellite> =>
	Option.all({
		domain: hostOf(env.VITE_CLERK_SATELLITE_DOMAIN),
		signInUrl: httpsUrl(env.VITE_CLERK_SIGN_IN_URL),
		signUpUrl: httpsUrl(env.VITE_CLERK_SIGN_UP_URL),
	})

export const clerkSatellite: Option.Option<ClerkSatellite> = satelliteOf(import.meta.env)

/** Whether this build hands sign-in to a primary. */
export const isClerkSatellite = Option.isSome(clerkSatellite)

/** The clerk-js script tag's attributes; a satellite names its domain, which clerk-js reads at construction. */
export const clerkScriptAttributes = (
	publishableKey: string,
	satellite: Option.Option<ClerkSatellite>,
): Readonly<Record<string, string>> =>
	Option.match(satellite, {
		onNone: () => ({ "data-clerk-js-script": "true", "data-clerk-publishable-key": publishableKey }),
		onSome: ({ domain }) => ({
			"data-clerk-js-script": "true",
			"data-clerk-publishable-key": publishableKey,
			"data-clerk-domain": domain,
		}),
	})

/**
 * The primary's sign-in or sign-up page with a `redirect_url` back to `returnTo` (absolute, on the
 * satellite). `__clerk_synced=false` makes the satellite sync the new session on return.
 */
export const satelliteHandoffUrl = (
	satellite: ClerkSatellite,
	page: "SignIn" | "SignUp",
	returnTo: string,
): string => {
	const back = new URL(returnTo)
	back.searchParams.set("__clerk_synced", "false")
	const url = new URL(page === "SignIn" ? satellite.signInUrl : satellite.signUpUrl)
	url.searchParams.set("redirect_url", back.href)
	return url.href
}

/** `clerk.load` options for a satellite: sign-in on the primary, and back to it after sign-out. */
export const satelliteLoadOptions = (satellite: ClerkSatellite, origin: string) => ({
	isSatellite: true,
	signInUrl: satellite.signInUrl,
	signUpUrl: satellite.signUpUrl,
	afterSignOutUrl: satelliteHandoffUrl(satellite, "SignIn", `${origin}/`),
})

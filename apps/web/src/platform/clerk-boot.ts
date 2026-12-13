import {
	Number as Num,
	Array as Arr,
	Duration,
	Effect,
	Fiber,
	Option,
	Record as Rec,
	Ref,
	Schema,
	String as Str,
} from "effect"
import { labEnabled, labPathOf } from "../lab/boot"
import { clerkAppearance, clerkLocalization } from "./clerk-appearance"
import { isClerkAuthEnabled } from "./auth-mode"
import { purgeForeignClerkCookies } from "./clerk-cookie-guard"
import type { ClerkGlobal } from "./clerk"
import { clerkJsUrl } from "@maple/domain/clerk-js-url"
import { allowedRedirectOriginsOf, loadAuthProducts } from "./auth-products"
import { clerkSatellite, clerkScriptAttributes, satelliteLoadOptions } from "./clerk-satellite"

export class ClerkLoadError extends Schema.TaggedError<ClerkLoadError>()("@maple/web/ClerkLoadError", {
	message: Schema.String,
	cause: Schema.Defect(),
}) {}

/** A loaded clerk-js, and when its load finished (ms since navigation start). */
interface LoadedClerk {
	readonly clerk: ClerkGlobal
	readonly readyAtMs: number
}

const publishableKey = Str.trim(import.meta.env.VITE_CLERK_PUBLISHABLE_KEY ?? "")
const signInUrl = Str.trim(import.meta.env.VITE_CLERK_SIGN_IN_URL ?? "") || "/sign-in"
const signUpUrl = Str.trim(import.meta.env.VITE_CLERK_SIGN_UP_URL ?? "") || "/sign-up"

const injectClerkJs = Effect.callback<void, ClerkLoadError>((resume) => {
	const script = document.createElement("script")
	// The exact URL index.html preloads (vite.config.ts), so this runs the bytes already fetched.
	script.src = clerkJsUrl(
		publishableKey,
		Option.getOrUndefined(Option.map(clerkSatellite, (satellite) => satellite.domain)),
	)
	script.async = true
	script.crossOrigin = "anonymous"
	Arr.forEach(Rec.toEntries(clerkScriptAttributes(publishableKey, clerkSatellite)), ([name, value]) =>
		script.setAttribute(name, value),
	)
	script.addEventListener("load", () => resume(Effect.void))
	script.addEventListener("error", (cause) =>
		resume(Effect.fail(new ClerkLoadError({ message: "Couldn't load Clerk", cause }))),
	)
	document.head.appendChild(script)
	// Interrupted (the load deadline): a later attempt injects its own tag.
	return Effect.sync(() => script.remove())
})

const currentClerk = Effect.suspend(() =>
	Effect.fromOption(
		Option.fromNullishOr(window.Clerk),
		() => new ClerkLoadError({ message: "window.Clerk is missing", cause: undefined }),
	),
)

/**
 * `clerk.load`'s options. A satellite signs in on the primary; the primary allows a `redirect_url`
 * back to a product's app, read only when one is on the page.
 */
const clerkLoadOptions: Effect.Effect<ClerkLoadOptions> = Effect.suspend(() =>
	Option.match(clerkSatellite, {
		onSome: (satellite) =>
			Effect.succeed<ClerkLoadOptions>({
				...satelliteLoadOptions(satellite, location.origin),
				signUpFallbackRedirectUrl: "/quick-start",
				appearance: clerkAppearance,
				localization: clerkLocalization,
			}),
		onNone: () =>
			Effect.map(loadAuthProducts(location.href), (products): ClerkLoadOptions => {
				const options = {
					signInUrl,
					signUpUrl,
					signUpFallbackRedirectUrl: "/quick-start",
					afterSignOutUrl: signInUrl,
					// `<ClerkProvider appearance localization>`: every Clerk surface inherits these.
					appearance: clerkAppearance,
					localization: clerkLocalization,
				}
				// Clerk's own default list stands unless a product's app may be returned to.
				return products.length === 0
					? options
					: {
							...options,
							allowedRedirectOrigins: allowedRedirectOriginsOf(location.origin, products),
						}
			}),
	}),
)

type ClerkLoadOptions = Readonly<Record<string, unknown>>

const CLERK_LOAD_TIMEOUT = Duration.seconds(20)

const sinceNavigationStart = Effect.sync(() => Num.round(performance.now(), 0))

/** Loads clerk-js the way `<ClerkProvider>` does (unless a stub already sits on `window`). */
const loadClerkJs: Effect.Effect<LoadedClerk, ClerkLoadError> = Effect.gen(function* () {
	yield* Effect.promise(() => purgeForeignClerkCookies(publishableKey))
	if (window.Clerk === undefined) {
		yield* injectClerkJs
	}
	const clerk = yield* currentClerk
	const options = yield* clerkLoadOptions
	yield* Effect.tryPromise({
		try: () => clerk.load(options),
		catch: (cause) => new ClerkLoadError({ message: "Clerk failed to load", cause }),
	})
	return { clerk, readyAtMs: yield* sinceNavigationStart }
})

const timedOut = new ClerkLoadError({ message: "Clerk did not load in time", cause: undefined })

interface Boot {
	readonly fiber: Fiber.Fiber<LoadedClerk, ClerkLoadError>
	readonly startedAtMs: number
}

const boot = Ref.makeUnsafe(Option.none<Boot>())

/**
 * Called by `boot.ts`, index.html's first script: it runs before the app's own bundle has
 * downloaded and evaluated, so Clerk's script and Frontend API call overlap that work.
 */
export const startClerkBoot = (): void => {
	if (!isClerkAuthEnabled || (labEnabled && labPathOf(location.pathname) !== undefined)) return
	const startedAtMs = Num.round(performance.now(), 0)
	Effect.runSync(Ref.set(boot, Option.some({ fiber: Effect.runFork(loadClerkJs), startedAtMs })))
}

const withDeadline = <A>(
	effect: Effect.Effect<A, ClerkLoadError>,
	onTimeout: Effect.Effect<void>,
): Effect.Effect<A, ClerkLoadError> =>
	Effect.timeoutOrElse(effect, {
		duration: CLERK_LOAD_TIMEOUT,
		orElse: () => Effect.andThen(onTimeout, Effect.fail(timedOut)),
	})

/** Boot timing on the current span (`LoadClerk`), whether the load succeeded or not. */
const annotated = (
	load: Effect.Effect<LoadedClerk, ClerkLoadError>,
	startedAtMs: number,
	bootedEarly: boolean,
): Effect.Effect<ClerkGlobal, ClerkLoadError> => {
	const annotate = (endMs: number) =>
		Effect.annotateCurrentSpan({
			"maple.clerk.load_start_ms": startedAtMs,
			"maple.clerk.load_end_ms": endMs,
			"maple.clerk.booted_early": bootedEarly,
		})
	return load.pipe(
		Effect.tap(({ readyAtMs }) => annotate(readyAtMs)),
		Effect.tapError(() => Effect.flatMap(sinceNavigationStart, annotate)),
		Effect.map(({ clerk }) => clerk),
	)
}

/**
 * The load `startClerkBoot` started, or a fresh one where it did not (lab pages, self-hosted).
 * The deadline counts from when the app asks, so a slow bundle download does not use it up.
 * Without one, a stalled script or `clerk.load` keeps the boot splash up forever.
 */
export const bootedClerk: Effect.Effect<ClerkGlobal, ClerkLoadError> = Effect.flatMap(
	Ref.get(boot),
	Option.match({
		onNone: () =>
			Effect.flatMap(sinceNavigationStart, (startedAtMs) =>
				annotated(withDeadline(loadClerkJs, Effect.void), startedAtMs, false),
			),
		// Interrupting the boot removes its script tag, as the old in-command deadline did.
		onSome: ({ fiber, startedAtMs }) =>
			annotated(withDeadline(Fiber.join(fiber), Fiber.interrupt(fiber)), startedAtMs, true),
	}),
)

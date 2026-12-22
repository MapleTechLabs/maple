/**
 * The native root's work: each is an Effect answering with a root message (the shell's and the
 * toast stack's work too, mapped into root messages), run by the one `RunRootWork` Command, so
 * every piece reads the app's resources and the page channels from the root's context.
 */
import { Command, type Query } from "effect/ui"
import type { BillingCustomer } from "@maple/domain/http"
import type { IsoDateTimeString } from "@maple/primitives"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { isChunkLoadError } from "@maple/web-data/lib/chunk-reload"
import { Number as Num, Array as Arr, Clock, Duration, Effect, Option, Schema } from "effect"
import { BillingCustomerCache } from "../data/billing-customer"
import { clearRememberedBilling, saveRememberedBilling } from "../kit/billing/remembered-billing"
import { identifySession } from "../data/analytics"
import { OrgCollections } from "../data/collections/org-collections"
import { IntegrationStatuses } from "../data/integration-statuses"
import { type DocumentFields, errorMessageOf, mutateDashboard } from "../pages/dashboards/model/kit/store"
import { saveSelectedPlanKnown } from "../pages/onboarding/model/plan-gate"
import { clearSessionToken, MapleAuthApi, readSessionToken, saveSessionToken } from "../platform/auth-api"
import { clearLastApiTrace, scopeLastApiTraceTo } from "../platform/last-api-trace"
import { loadClerk } from "../platform/clerk"
import type { Resources } from "../platform/resources"
import type { SessionIdentity } from "../platform/session-identity"
import { readSessionTimeRange, writeSessionTimeRange } from "../platform/session-time-range"
import type { SessionTimeRange } from "../route/session-time-range"
import type { NativePageEnvelope } from "../context"
import type { IslandEvent } from "../outbox"
import { signOutClearingSaved } from "../queries/persistence"
import type { RootToastAction } from "../page-context"
import type { AppRoute, RouteTag } from "../route"
import { RootMessage } from "./model"
import { entryFor, type LazyModule, type LazyPageEntry, PageChannels } from "./pages"
import { runPreloads } from "./preload"

/** What the root's work reads. */
export type RootServices = Resources | PageChannels

/** The root's work; the query cache comes from the runtime with each run. */
export type RootEffect = Effect.Effect<RootMessage, never, RootServices | Query.Cache>

/** How long a signed-out Clerk answer may still turn into a session on a hard refresh. */
const AUTH_SETTLE_TIMEOUT = Duration.seconds(2)
/** How long a first visit holds the boot splash on the customer read before failing open. */
const CUSTOMER_SPLASH_GRACE = Duration.seconds(4)

const completed = <A, R>(effect: Effect.Effect<A, never, R>) => Effect.as(effect, RootMessage.Completed())

/** A rejected token is cleared, an unreachable API keeps it. */
export const checkSession: RootEffect = Effect.gen(function* () {
	const maybeToken = yield* readSessionToken
	if (Option.isNone(maybeToken)) return RootMessage.FailedCheckSession()
	const auth = yield* MapleAuthApi
	const tenant = yield* auth.session(maybeToken.value)
	return RootMessage.SucceededCheckSession({ orgId: tenant.orgId })
}).pipe(
	Effect.catchTag("@maple/web/SessionCheckError", (error) =>
		error.reason === "Rejected"
			? Effect.as(clearSessionToken, RootMessage.FailedCheckSession())
			: Effect.succeed(RootMessage.FailedCheckSession()),
	),
)

export const saveToken = (token: string): RootEffect =>
	Effect.as(saveSessionToken(token), RootMessage.CompletedSaveSessionToken())

export const loadClerkSession: RootEffect = loadClerk.pipe(
	Effect.map((snapshot) => RootMessage.CompletedLoadClerk({ snapshot })),
	Effect.catchTag("@maple/web/ClerkLoadError", (error) =>
		Effect.succeed(RootMessage.FailedLoadClerk({ message: error.message })),
	),
)

export const waitForAuthSettle: RootEffect = Effect.as(
	Effect.sleep(AUTH_SETTLE_TIMEOUT),
	RootMessage.ElapsedAuthSettle(),
)

/** The saved query answers and last API trace are the user's: they go before the session does. */
export const signOut: RootEffect = completed(
	Effect.andThen(Effect.sync(clearLastApiTrace), signOutClearingSaved),
)

/** Drops any held API trace when a session expires or signs out before re-entering the same org. */
export const resetLastApiTrace: RootEffect = completed(Effect.sync(clearLastApiTrace))

export const identify = (identity: SessionIdentity | null): RootEffect => completed(identifySession(identity))

/** `GET /internal/billing/customer`, for the org it was asked for. */
export const loadCustomer = (orgId: string, refresh: boolean): RootEffect =>
	Effect.gen(function* () {
		const customer = yield* (yield* BillingCustomerCache).get({ orgId, refresh })
		const readAtMs = yield* Clock.currentTimeMillis
		return RootMessage.SucceededLoadCustomer({ orgId, customer, readAtMs })
	}).pipe(Effect.orElseSucceed(() => RootMessage.FailedLoadCustomer({ orgId })))

export const waitCustomerGrace = (orgId: string): RootEffect =>
	Effect.as(Effect.sleep(CUSTOMER_SPLASH_GRACE), RootMessage.ElapsedCustomerGrace({ orgId }))

export const savePlanKnown = (orgId: string, mayRenderApp: boolean): RootEffect =>
	completed(saveSelectedPlanKnown(orgId, mayRenderApp))

export const saveBilling = (orgId: string, customer: BillingCustomer | null): RootEffect =>
	completed(saveRememberedBilling(orgId, customer))

/** Every org's remembered billing goes once the session has ended. */
export const forgetBilling: RootEffect = completed(clearRememberedBilling)

export const readTimeRange = (orgId: string): RootEffect =>
	Effect.map(Effect.all([readSessionTimeRange(orgId), Clock.currentTimeMillis]), ([value, nowMs]) =>
		RootMessage.LoadedSessionTimeRange({ orgId, value, nowMs }),
	)

export const writeTimeRange = (orgId: string, value: SessionTimeRange): RootEffect =>
	Effect.andThen(writeSessionTimeRange(orgId, value), Clock.currentTimeMillis).pipe(
		Effect.map((nowMs) => RootMessage.WroteSessionTimeRange({ nowMs })),
	)

/** A fresh collection set; every live query moves onto it. */
export const reconnectOrgCollections: RootEffect = completed(
	Effect.flatMap(Effect.service(OrgCollections), (collections) => collections.recreate),
)

type RestoreAction = Extract<RootToastAction, { readonly _tag: "RestoreDashboardWidgets" }>

/** The removed widgets back on the board, in their group when it was deleted with them. */
export const withRestored = (
	document: DocumentFields,
	{ widgets, section }: Pick<RestoreAction, "widgets" | "section">,
	nowIso: IsoDateTimeString,
): DocumentFields => {
	const missing = Arr.filter(widgets, (widget) => !Arr.some(document.widgets, (w) => w.id === widget.id))
	if (missing.length === 0) return document
	const sections = document.sections ?? []
	return {
		...document,
		widgets: [...document.widgets, ...missing],
		...(section !== undefined && !Arr.some(sections, (current) => current.id === section.group.id)
			? {
					sections: [
						...Arr.take(sections, section.index),
						section.group,
						...Arr.drop(sections, section.index),
					],
				}
			: undefined),
		updatedAt: nowIso,
	}
}

/** A dashboard toast's Undo, wherever the user is now. */
export const restoreDashboardWidgets = (
	action: RestoreAction,
): Effect.Effect<string | null, never, RootServices> =>
	mutateDashboard(action.orgId, action.dashboardId, (document, nowIso) =>
		withRestored(document, action, nowIso),
	).pipe(
		Effect.as(null),
		Effect.catch((error) => Effect.succeed(errorMessageOf(error))),
	)

/** The reads of the org the new page opens under; another org's are dropped (`ReleaseReads`). */
export const scopeReadsTo = (orgId: string): RootEffect =>
	completed(
		Effect.gen(function* () {
			scopeLastApiTraceTo(orgId)
			yield* (yield* IntegrationStatuses).scopeTo(orgId)
		}),
	)

/** One of the root's events for the page instance `islandKey` (dropped once it is gone). */
export const publishToPage = (islandKey: string, event: IslandEvent): RootEffect =>
	completed(Effect.flatMap(Effect.service(PageChannels), (channels) => channels.publish(islandKey, event)))

class PageChunkLoadError extends Schema.TaggedError<PageChunkLoadError>()(
	"@maple/web/root/PageChunkLoadError",
	{ failure: LoadFailure, isStaleChunk: Schema.Boolean },
) {}

const importLazyModule = <A>(mod: LazyModule<A>) =>
	Effect.tryPromise({
		try: () => mod.load(),
		catch: (cause) =>
			new PageChunkLoadError({
				failure: toLoadFailure(cause),
				isStaleChunk: isChunkLoadError(cause),
			}),
	})

/** Loads a lazy page or onboarding chunk; reports success or classified failure back to the root. */
export const loadPageChunk = <A>(routeTag: RouteTag, mod: LazyModule<A>): Effect.Effect<RootMessage> =>
	importLazyModule(mod).pipe(
		Effect.match({
			onFailure: (error) =>
				RootMessage.FailedPageChunk({
					routeTag,
					failure: error.failure,
					isStaleChunk: error.isStaleChunk,
				}),
			onSuccess: () => RootMessage.LoadedPageChunk({ routeTag }),
		}),
	)

/** Warms a lazy page chunk and runs its route preloads; failures stay silent for speculative intent. */
export const preloadLazyRoute = (
	entry: LazyPageEntry,
	route: AppRoute,
	envelope: NativePageEnvelope,
	nowMs: number,
): RootEffect =>
	importLazyModule(entry).pipe(
		Effect.flatMap((loaded) =>
			Option.match(entryFor(loaded, route), {
				onNone: () => Effect.void,
				onSome: ([page]) => {
					const preloads = page.preload(route, envelope, nowMs)
					return preloads.length === 0 ? Effect.void : runPreloads(preloads)
				},
			}),
		),
		Effect.as(RootMessage.Completed()),
		Effect.catchTag("@maple/web/root/PageChunkLoadError", () => Effect.succeed(RootMessage.Completed())),
	)

/** Who hears each in-app navigation (the root's telemetry opens its `navigate` span); none in a lab. */
interface NavigationListener {
	current: (pathname: string) => void
}

const navigationListener: NavigationListener = { current: () => undefined }

export const listenToNavigations = (listener: (pathname: string) => void): void => {
	navigationListener.current = listener
}

/** The URL moved (a link, Back or Forward, a navigation the root ran). */
export const navigated = (): void => navigationListener.current(window.location.pathname)

/** A full page load to another origin, with the development auth token that origin needs. */
export const leaveForUrl = (url: string): RootEffect =>
	completed(Effect.sync(() => window.location.assign(window.Clerk?.buildUrlWithAuth?.(url) ?? url)))

/** `history.pushState` / `replaceState`, then the root reads the new URL. */
export const navigateUrl = (url: string, isReplace: boolean): RootEffect =>
	Effect.sync(() => {
		const before = window.location.pathname
		if (isReplace) window.history.replaceState(null, "", url)
		else window.history.pushState(null, "", url)
		if (window.location.pathname !== before) navigated()
		return RootMessage.ChangedUrl({ href: window.location.href })
	})

/**
 * Effects waiting for their Command, by id. A Command's args are data, so the root's `update` parks
 * each Effect here and issues `RunRootWork` with its id; the Command takes it once (a replayed id,
 * as devtools time travel sends, never answers again).
 */
class ParkedWork {
	private readonly parked = new Map<string, RootEffect>()
	private next = 0

	park(name: string, effect: RootEffect): string {
		this.next = Num.increment(this.next)
		const id = `${name}:${this.next}`
		this.parked.set(id, effect)
		return id
	}

	take(id: string): RootEffect {
		return Effect.suspend(() => {
			const effect = this.parked.get(id)
			this.parked.delete(id)
			return effect ?? Effect.never
		})
	}
}

const parked = new ParkedWork()

/** Runs one parked Effect with the root's context. */
export class RunRootWork extends Command.Service<RunRootWork>()("root/RunRootWork", {
	args: { id: Schema.String },
	success: RootMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.context<RootServices>(),
			(context) =>
				({ id }: { readonly id: string }) =>
					Effect.provideContext(parked.take(id), context),
		),
	)
}

/** Each issued Command's name, for tests and devtools (every one is `RunRootWork`). */
const names = new WeakMap<RootCommand, string>()

/** The root's work traced under its own name, as the Foldkit root's Commands were. */
const NAMED_WORK: ReadonlySet<string> = new Set([
	"LoadClerk",
	"CheckSession",
	"LoadCustomer",
	"IdentifySession",
])

/** An Effect as a Command the root runs, named `name`. */
export const run = (name: string, effect: RootEffect): RootCommand => {
	const traced = NAMED_WORK.has(name) ? Effect.withSpan(effect, name) : effect
	const command = RunRootWork.make({ id: parked.park(name, traced) })
	names.set(command, name)
	return command
}

/** The name a root Command was issued under. */
export const commandNameOf = (command: RootCommand): string => names.get(command) ?? "unknown"

export type RootCommand = ReturnType<typeof RunRootWork.make>

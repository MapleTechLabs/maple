/**
 * The native root's update steps (pure): a step is the next Model and the Commands to run. The
 * shell and the toast stack fold their own updates and hand back their work as Effects; the rest
 * is the settle, navigation, toasts and page reports of the root.
 */
import { Array as Arr, Clock, Effect, Option, Schema, String as Str, Struct } from "effect"
import { addToast, updateToasts, type ToastStep } from "@maple/views/kit/ToastStack"
import * as Toast from "@maple/views/kit/toast.helpers"
import { fromString as urlFromString } from "@/route/url"
import { homeKey, recordVisit, sectionForRoute } from "../data/overview-layout"
import type { NavigationToast } from "../page-context"
import { rendersShell } from "../shell/chrome"
import { CustomerData } from "../pages/onboarding/model/plan-gate"
import { isClerkAuthEnabled } from "../platform/auth-mode"
import { isPublicRoute, urlToAppRoute } from "../route"
import { completeRangeOf, isWithin, SessionTimeRange, withSessionRange } from "../route/session-time-range"
import { NO_RAILS } from "../outbox"
import {
	loadCustomer,
	loadPageChunk,
	leaveForUrl,
	navigateUrl,
	preloadLazyRoute,
	publishToPage,
	readTimeRange,
	type RootCommand,
	run,
	scopeReadsTo,
	signOut as signOutEffect,
	waitCustomerGrace,
	writeTimeRange,
} from "./commands"
import { PageChunkLoad, RootMessage, type RootModel } from "./model"
import { onboardingScreen } from "./onboarding-loader"
import { entryById, entryFor, lazyEntryFor, type PageEntry } from "./pages"
import {
	isHeldBySplash,
	isLabMode,
	isRouteHeldBack,
	isWrongRegion,
	mediaOf,
	openOnboardingKeyOf,
	pageContextOf,
	redirectOf,
	sessionOrgOf,
} from "./session"
import { runPreloads } from "./preload"
import { ShellMessage, type ShellOut } from "./shell/message"
import { enterOrg, type ShellStep } from "./shell/reads"
import { updateShell } from "./shell/update"

export type { RootCommand }

export interface Step {
	readonly model: RootModel
	readonly commands: ReadonlyArray<RootCommand>
}

export const stay = (model: RootModel, commands: ReadonlyArray<RootCommand> = []): Step => ({
	model,
	commands,
})

/** Runs `next` on the step's Model, keeping the Commands of both in order. */
export const andThen = (step: Step, next: (model: RootModel) => Step): Step => {
	const after = next(step.model)
	return { model: after.model, commands: [...step.commands, ...after.commands] }
}

export const sequence =
	(...steps: ReadonlyArray<(model: RootModel) => Step>) =>
	(model: RootModel): Step =>
		Arr.reduce(steps, stay(model), andThen)

// SHELL, TOASTS

const toShell = (message: ShellMessage) => RootMessage.GotShellMessage({ message })
const toToast = (message: Toast.Message) => RootMessage.GotToastMessage({ message })

/** What the shell reports, as the root acts on it. */
const shellOut =
	(out: ShellOut) =>
	(model: RootModel): Step => {
		switch (out._tag) {
			case "SettledInfraSurfaces":
				return model.page === null
					? stay(model)
					: stay(model, [
							run(
								"PublishSettledSurfaces",
								publishToPage(model.page.islandKey, { _tag: "SettledInfraSurfaces" }),
							),
						])
			case "RequestedSignOut":
				return stay(model, [run("SignOutOfClerk", signOutEffect)])
			case "RequestedErrorToast":
				return showToast(model, { type: "error", title: out.title, description: "" })
			case "RequestedCustomerRefresh":
				return refreshCustomer(model)
		}
	}

/** The shell's step written into the root, its work run and its report acted on. */
export const applyShell = (model: RootModel, step: ShellStep): Step => {
	const applied = stay(
		step.model === model.shell ? model : { ...model, shell: step.model },
		Arr.map(step.work, (work) => run(work.name, Effect.map(work.effect, toShell))),
	)
	return step.out === undefined ? applied : andThen(applied, shellOut(step.out))
}

export const foldShell = (model: RootModel, message: ShellMessage): Step =>
	applyShell(model, updateShell(model.shell, message))

const applyToasts = (model: RootModel, step: ToastStep): Step =>
	stay(
		{ ...model, toasts: step.model },
		Arr.map(step.work, (effect) => run("ToastWork", Effect.map(effect, toToast))),
	)

export const foldToast = (model: RootModel, message: Toast.Message): Step =>
	applyToasts(model, updateToasts(model.toasts, message))

type ToastRequest = typeof NavigationToast.Type & {
	readonly action?: Readonly<{ label: string; islandKey: string; actionId: string }> | null | undefined
}

/** A toast; a page's action waits under the toast's id, a root action too. */
export const showToast = (model: RootModel, request: ToastRequest): Step => {
	const toastId = Toast.nextToastId(model.toasts)
	const action = request.action ?? null
	const rootAction = action === null ? (request.rootAction ?? null) : null
	const actionLabel = action?.label ?? rootAction?.label
	const base: Toast.AddOptions = {
		type: request.type,
		title: request.title,
		description: request.description,
	}
	const timed: Toast.AddOptions =
		request.timeoutMs === null || request.timeoutMs === undefined
			? base
			: { ...base, timeoutMs: request.timeoutMs }
	const options: Toast.AddOptions = actionLabel === undefined ? timed : { ...timed, actionLabel }
	return applyToasts(
		{
			...model,
			toastActions:
				action === null
					? model.toastActions
					: {
							...model.toastActions,
							[toastId]: { islandKey: action.islandKey, actionId: action.actionId },
						},
			toastRootActions:
				rootAction === null
					? model.toastRootActions
					: { ...model.toastRootActions, [toastId]: rootAction.action },
		},
		addToast(model.toasts, options),
	)
}

/** A toast left the screen: what its button would send goes too. */
export const withoutToastActions = (model: RootModel, toastId: string): RootModel => ({
	...model,
	toastActions: Struct.omit(model.toastActions, [toastId]),
	toastRootActions: Struct.omit(model.toastRootActions, [toastId]),
})

// NAVIGATION

const pathOf = (href: string): string => {
	const url = new URL(href, "http://app.invalid")
	return `${url.pathname}${url.search}`
}

/** `sessionTimeRangeSearchMiddleware`: the URL a navigation lands on, the remembered window added. */
const sessionRangeUrl = (model: RootModel, url: string): Option.Option<string> => {
	const state = model.sessionTimeRange
	if (state === null || !state.isLoaded || !Option.contains(sessionOrgOf(model), state.orgId))
		return Option.none()
	return Option.flatMap(urlFromString(new URL(url, "http://app.invalid").href), (parsed) =>
		withSessionRange(urlToAppRoute(parsed), pathOf(url), state.value, state.nowMs, model.timeZone),
	)
}

/**
 * An in-app navigation past the page's guard: the remembered window joins the URL it builds. A
 * page that blocks leaving hears `BlockedNavigation` instead.
 */
/** Where a link to `url` lands: the remembered window joined in. */
export const linkTargetOf = (model: RootModel, url: string): string =>
	Option.getOrElse(sessionRangeUrl(model, url), () => url)

export const navigateTo = (
	model: RootModel,
	url: string,
	isReplace: boolean,
	_entries: ReadonlyArray<PageEntry>,
): Step => {
	// An absolute URL on another origin (a product's app, the primary's sign-in) is a full page load.
	if (URL.canParse(url) && new URL(url).origin !== window.location.origin)
		return stay(model, [run("LeaveForUrl", leaveForUrl(url))])
	const target = Option.getOrElse(sessionRangeUrl(model, url), () => url)
	return stay(model, [run(isReplace ? "ReplaceUrl" : "NavigateInternal", navigateUrl(target, isReplace))])
}

// SETTLE

const refreshCustomer = (model: RootModel): Step =>
	model.customer.orgId === null
		? stay(model)
		: stay(model, [run("LoadCustomer", loadCustomer(model.customer.orgId, true))])

export { refreshCustomer }

const followRedirects =
	(entries: ReadonlyArray<PageEntry>) =>
	(model: RootModel): Step =>
		Option.match(redirectOf(model), {
			onNone: () => stay(model),
			onSome: ({ url, isReplace }) => navigateTo(model, url, isReplace, entries),
		})

/**
 * The route's page preload, run while the splash holds it: the page that mounts when the customer
 * read returns finds its chunk and first reads cached or in flight.
 */
const preloadHeldPage = (model: RootModel, entries: ReadonlyArray<PageEntry>): ReadonlyArray<RootCommand> =>
	Option.match(pageContextOf(model), {
		onNone: () => [],
		onSome: (context) => {
			const envelope = { context, media: mediaOf(model) }
			return Option.match(entryFor(entries, model.route), {
				onSome: ([entry]) => [
					run(
						"PreloadHeldPage",
						Effect.as(
							Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
								runPreloads(entry.preload(model.route, envelope, nowMs)),
							),
							RootMessage.Completed(),
						),
					),
				],
				onNone: () =>
					Option.match(lazyEntryFor(entries, model.route), {
						onNone: () => [],
						onSome: (lazyEntry) => [
							run(
								"PreloadHeldPage",
								Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
									preloadLazyRoute(lazyEntry, model.route, envelope, nowMs),
								),
							),
						],
					}),
			})
		},
	})

/** Once Clerk has an org this region serves, its customer is read once; a held page preloads meanwhile. */
const loadCustomerStep =
	(entries: ReadonlyArray<PageEntry>) =>
	(model: RootModel): Step => {
		if (!isClerkAuthEnabled || isLabMode()) return stay(model)
		const maybeOrgId = sessionOrgOf(model)
		const isServed = Option.exists(
			Option.flatMap(Option.fromNullishOr(model.clerkSnapshot), (s) => s.maybeOrganization),
			(organization) => organization.isServedHere,
		)
		if (Option.isNone(maybeOrgId) || !isServed || model.customer.orgId === maybeOrgId.value)
			return stay(model)
		const orgId = maybeOrgId.value
		const next: RootModel = { ...model, customer: { orgId, data: CustomerData.Loading() } }
		return stay(next, [
			run("LoadCustomer", loadCustomer(orgId, false)),
			...(model.knownToRenderApp[orgId] === true
				? []
				: [run("WaitCustomerGrace", waitCustomerGrace(orgId))]),
			...(isHeldBySplash(next) ? preloadHeldPage(next, entries) : []),
		])
	}

/** The shell boots on its first shell route for the org. */
const loadShell = (model: RootModel): Step =>
	Option.match(sessionOrgOf(model), {
		onNone: () => stay(model),
		onSome: (orgId) =>
			isPublicRoute(model.route) || isWrongRegion(model) || !rendersShell(model.route)
				? stay(model)
				: applyShell(model, enterOrg(orgId)(model.shell)),
	})

/** How many left pages are kept to revive. */
const PARKED_PAGES_MAX = 4

const orgOfKey = (islandKey: string): string => Arr.lastNonEmpty(Str.split(islandKey, "|"))

/**
 * The parked pages after leaving the open page for `enteredKey` (none: a route with no page): the
 * left one first when its page revives, the entered one taken out, only the entered org's kept.
 */
const parkedAfter = (
	model: RootModel,
	entries: ReadonlyArray<PageEntry>,
	enteredKey: string | null,
): RootModel["parked"] => {
	const left = model.page
	const isParking =
		left !== null &&
		left.islandKey !== enteredKey &&
		Option.exists(entryById(entries, left.id), (entry) => entry.isRevivable)
	const kept = Arr.filter(
		[...(isParking && left !== null ? [{ ...left, isBlocking: false }] : []), ...model.parked],
		(parked) =>
			enteredKey === null ||
			(parked.islandKey !== enteredKey && orgOfKey(parked.islandKey) === orgOfKey(enteredKey)),
	)
	return Arr.dedupeWith(kept, (a, b) => a.islandKey === b.islandKey).slice(0, PARKED_PAGES_MAX)
}

/** The route's page: kept while its instance key and org hold, revived when parked, loaded lazily if unloaded. */
const loadPage =
	(entries: ReadonlyArray<PageEntry>) =>
	(model: RootModel): Step => {
		if (Option.isSome(openOnboardingKeyOf(model)) && onboardingScreen.peek() === undefined) {
			const routeTag = model.route._tag
			const cleared: RootModel =
				model.page === null
					? model
					: { ...model, page: null, parked: parkedAfter(model, entries, null) }
			if (
				(cleared.pageChunkLoad._tag === "Loading" || cleared.pageChunkLoad._tag === "Failed") &&
				cleared.pageChunkLoad.routeTag === routeTag
			)
				return stay(cleared)
			return stay({ ...cleared, pageChunkLoad: PageChunkLoad.Loading({ routeTag }) }, [
				run("LoadPageChunk", loadPageChunk(routeTag, onboardingScreen)),
			])
		}
		const context = Option.filter(pageContextOf(model), () => !isRouteHeldBack(model))
		const opened = Option.flatMap(context, (pageContext) =>
			Option.map(entryFor(entries, model.route), ([entry, key]) => ({
				entry,
				islandKey: `${entry.id}|${key}|${pageContext.orgId}`,
				orgId: pageContext.orgId,
				viewer: pageContext.audience === "operator" ? pageContext.overviewViewer : undefined,
			})),
		)
		return Option.match(opened, {
			onNone: () => {
				const maybeLazy = Option.flatMap(context, () => lazyEntryFor(entries, model.route))
				return Option.match(maybeLazy, {
					onNone: () => {
						const idle =
							model.pageChunkLoad._tag === "Idle"
								? model
								: { ...model, pageChunkLoad: PageChunkLoad.Idle() }
						return idle.page === null
							? stay(idle)
							: stay({ ...idle, page: null, parked: parkedAfter(idle, entries, null) })
					},
					onSome: (lazyEntry) => {
						const routeTag = model.route._tag
						const cleared: RootModel =
							model.page === null
								? model
								: { ...model, page: null, parked: parkedAfter(model, entries, null) }
						if (
							(cleared.pageChunkLoad._tag === "Loading" ||
								cleared.pageChunkLoad._tag === "Failed") &&
							cleared.pageChunkLoad.routeTag === routeTag
						)
							return stay(cleared)
						return stay({ ...cleared, pageChunkLoad: PageChunkLoad.Loading({ routeTag }) }, [
							run("LoadPageChunk", loadPageChunk(routeTag, lazyEntry)),
						])
					},
				})
			},
			onSome: ({ entry, islandKey, orgId, viewer }) => {
				const idle =
					model.pageChunkLoad._tag === "Idle"
						? model
						: { ...model, pageChunkLoad: PageChunkLoad.Idle() }
				if (idle.page?.islandKey === islandKey)
					return stay(
						idle.page.route === idle.route
							? idle
							: { ...idle, page: { ...idle.page, route: idle.route } },
					)
				const section = sectionForRoute(idle.route._tag)
				const isNewOrg = idle.page === null || !Str.endsWith(`|${orgId}`)(idle.page.islandKey)
				const revived = Arr.findFirst(idle.parked, (parked) => parked.islandKey === islandKey)
				const page = Option.getOrElse(
					Option.map(revived, (found) => ({ ...found, route: idle.route })),
					() => ({
						id: entry.id,
						islandKey,
						route: idle.route,
						breadcrumbs: entry.breadcrumbs,
						isBlocking: false,
						leavePrompt: null,
						source: null,
						topbar: null,
						rails: NO_RAILS,
					}),
				)
				const next: RootModel = { ...idle, page, parked: parkedAfter(idle, entries, islandKey) }
				const sourced: Step =
					entry.hasSource && idle.shell.sources._tag === "Idle"
						? foldShell(next, ShellMessage.RequestedSources({ isRefresh: false }))
						: stay(next)
				return andThen(sourced, (after) =>
					stay(after, [
						...(section === null || viewer === undefined || isLabMode()
							? []
							: [
									run(
										"RecordOverviewVisit",
										Effect.map(Clock.currentTimeMillis, (nowMs) => {
											recordVisit(homeKey(orgId, viewer.userId), section, nowMs)
											return RootMessage.Completed()
										}),
									),
								]),
						...(isNewOrg ? [run("ReleaseReads", scopeReadsTo(orgId))] : []),
						...(Option.isSome(revived)
							? [run("PublishRevived", publishToPage(islandKey, { _tag: "Revived" }))]
							: []),
					]),
				)
			},
		})
	}

const encodeRange = Schema.encodeSync(Schema.fromJsonString(SessionTimeRange))

/** Saves the session time range after a navigation settles; the org's memory is read once first. */
const syncSessionTimeRange = (model: RootModel): Step =>
	Option.match(sessionOrgOf(model), {
		onNone: () => stay(model),
		onSome: (orgId) => {
			const state = model.sessionTimeRange
			if (state === null || state.orgId !== orgId)
				return stay({ ...model, sessionTimeRange: { orgId, value: {}, nowMs: 0, isLoaded: false } }, [
					run("ReadSessionTimeRange", readTimeRange(orgId)),
				])
			if (!state.isLoaded) return stay(model)
			return Option.match(
				Option.filter(
					completeRangeOf(model.route),
					(value) =>
						encodeRange(value) !== encodeRange(state.value) &&
						isWithin(value, Number.POSITIVE_INFINITY, state.nowMs, model.timeZone),
				),
				{
					onNone: () => stay(model),
					onSome: (value) =>
						stay({ ...model, sessionTimeRange: { ...state, value } }, [
							run("WriteSessionTimeRange", writeTimeRange(orgId, value)),
						]),
				},
			)
		},
	})

export { syncSessionTimeRange }

/** Everything that reads the route or the session (the Foldkit root's `settle`). */
export const settle = (entries: ReadonlyArray<PageEntry>) =>
	sequence(
		followRedirects(entries),
		loadCustomerStep(entries),
		loadShell,
		loadPage(entries),
		syncSessionTimeRange,
	)

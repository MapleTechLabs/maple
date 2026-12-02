// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The native root's update steps (pure): a step is the next Model and the Commands to run. The
 * shell, toast and tooltip steps fold the Foldkit modules through the bridge; the rest is the
 * Foldkit root's `update.ts` (settle, navigation, toasts, page reports) for native pages.
 */
import { Array as Arr, Option, Schema, String as Str, Struct } from "effect"
import * as Toast from "@maple/views/ui/toast"
import * as TooltipHost from "@maple/views/ui/tooltip-host"
import { fromString as urlFromString } from "foldkit/url"
import type { NavigationToast } from "../../page/contract"
import { rendersShell } from "../../page/chrome"
import { accessOf, CustomerData } from "../../page/onboarding/plan-gate"
import { isClerkAuthEnabled } from "../../platform/auth-mode"
import { isPublicRoute, urlToAppRoute } from "../../route"
import { completeRangeOf, isWithin, SessionTimeRange, withSessionRange } from "../../route/session-time-range"
import * as Shell from "../../shell"
import { NO_RAILS } from "../outbox"
import {
	loadCustomer,
	navigateUrl,
	parked,
	readTimeRange,
	RunBridged,
	run,
	scopeReadsTo,
	waitCustomerGrace,
	writeTimeRange,
} from "./commands"
import { RootMessage, type RootModel } from "./model"
import { entryFor, type NativePageEntry } from "./pages"
import { isLabMode, isRouteHeldBack, isWrongRegion, pageContextOf, redirectOf, sessionOrgOf } from "./session"

export type RootCommand = ReturnType<typeof run>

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

const bridged = <A>(
	commands: ReadonlyArray<{ readonly name: string; readonly effect: RootCommandEffect<A> }> | undefined,
	toMessage: (message: A) => RootMessage,
): ReadonlyArray<RootCommand> => Arr.map(parked.parkAll(commands, toMessage), (id) => RunBridged.make({ id }))

type RootCommandEffect<A> = Parameters<typeof parked.park<A>>[0]["effect"]

// SHELL, TOASTS, TOOLTIP

const toShell = (message: Shell.Message) => RootMessage.GotShellMessage({ message })
const toToast = (message: Toast.Message) => RootMessage.GotToastMessage({ message })

type ShellReturn = ReturnType<typeof Shell.update>

/** What the shell reports, as the root acts on it (the Foldkit root's `shellFoldConfig`). */
const shellOut =
	(out: Shell.OutMessage, entries: ReadonlyArray<NativePageEntry>) =>
	(model: RootModel): Step => {
		switch (out._tag) {
			// Pages read the pin from their context: it reaches them as props.
			case "ChangedGlobalNamespace":
				return stay(model)
			case "SettledInfraSurfaces":
				return model.page === null
					? stay(model)
					: stay(model, [run("PublishSettledSurfaces", publishEvent(model.page.islandKey))])
			// The Clerk switcher switches orgs itself (`SwitchOrganization`).
			case "RequestedOrganizationSwitch":
				return stay(model)
			case "RequestedSignOut":
				return stay(model, [run("SignOutOfClerk", signOutEffect)])
			case "RequestedErrorToast":
				return showToast(model, { type: "error", title: out.title, description: "" })
			case "RequestedCustomerRefresh":
				return refreshCustomer(model)
			case "RequestedNavigation":
				return navigateTo(model, out.url, false, entries)
		}
	}

import { publishToPage, signOut as signOutEffect } from "./commands"

const publishEvent = (islandKey: string) => publishToPage(islandKey, { _tag: "SettledInfraSurfaces" })

/** The shell's step written into the root, its Commands run and its report acted on. */
export const applyShell = (
	model: RootModel,
	result: ShellReturn,
	entries: ReadonlyArray<NativePageEntry>,
): Step => {
	const step = stay({ ...model, shell: result.model }, bridged(result.commands, toShell))
	return result.outMessage === undefined ? step : andThen(step, shellOut(result.outMessage, entries))
}

export const foldShell = (
	model: RootModel,
	message: Shell.Message,
	entries: ReadonlyArray<NativePageEntry>,
): Step => applyShell(model, Shell.update(model.shell, message), entries)

export const foldToast = (model: RootModel, message: Toast.Message): Step => {
	const result = Toast.update(model.toasts, message)
	return stay({ ...model, toasts: result.model }, bridged(result.commands, toToast))
}

export const foldTooltip = (model: RootModel, message: TooltipHost.Message): Step => {
	const result = TooltipHost.update(model.tooltip, message)
	return stay(
		{ ...model, tooltip: result.model },
		bridged(result.commands, (child: TooltipHost.Message) =>
			RootMessage.GotTooltipMessage({ message: child }),
		),
	)
}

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
	const added = Toast.add(model.toasts, options)
	return stay(
		{
			...model,
			toasts: added.model,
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
		bridged(added.commands, toToast),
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
export const navigateTo = (
	model: RootModel,
	url: string,
	isReplace: boolean,
	_entries: ReadonlyArray<NativePageEntry>,
): Step => {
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
	(entries: ReadonlyArray<NativePageEntry>) =>
	(model: RootModel): Step =>
		Option.match(redirectOf(model), {
			onNone: () => stay(model),
			onSome: ({ url, isReplace }) => navigateTo(model, url, isReplace, entries),
		})

/** Once Clerk has an org this region serves, its customer is read once. */
const loadCustomerStep = (model: RootModel): Step => {
	if (!isClerkAuthEnabled || isLabMode()) return stay(model)
	const maybeOrgId = sessionOrgOf(model)
	const isServed = Option.exists(
		Option.flatMap(Option.fromNullishOr(model.clerkSnapshot), (s) => s.maybeOrganization),
		(organization) => organization.isServedHere,
	)
	if (Option.isNone(maybeOrgId) || !isServed || model.customer.orgId === maybeOrgId.value)
		return stay(model)
	const orgId = maybeOrgId.value
	return stay({ ...model, customer: { orgId, data: CustomerData.Loading() } }, [
		run("LoadCustomer", loadCustomer(orgId, false)),
		...(model.knownToRenderApp[orgId] === true
			? []
			: [run("WaitCustomerGrace", waitCustomerGrace(orgId))]),
	])
}

/** The shell boots on its first shell route for the org. */
const loadShell =
	(entries: ReadonlyArray<NativePageEntry>) =>
	(model: RootModel): Step =>
		Option.match(sessionOrgOf(model), {
			onNone: () => stay(model),
			onSome: (orgId) =>
				isPublicRoute(model.route) || isWrongRegion(model) || !rendersShell(model.route)
					? stay(model)
					: applyShell(model, Shell.enter(orgId)(model.shell), entries),
		})

/** The route's page: kept while its instance key and org hold, else a new instance. */
const loadPage =
	(entries: ReadonlyArray<NativePageEntry>) =>
	(model: RootModel): Step => {
		const context = Option.filter(pageContextOf(model), () => !isRouteHeldBack(model))
		const opened = Option.flatMap(context, (pageContext) =>
			Option.map(entryFor(entries, model.route), ([entry, key]) => ({
				entry,
				islandKey: `${entry.id}|${key}|${pageContext.orgId}`,
				orgId: pageContext.orgId,
			})),
		)
		return Option.match(opened, {
			onNone: () => (model.page === null ? stay(model) : stay({ ...model, page: null })),
			onSome: ({ entry, islandKey, orgId }) => {
				if (model.page?.islandKey === islandKey) return stay(model)
				const isNewOrg = model.page === null || !Str.endsWith(`|${orgId}`)(model.page.islandKey)
				const page = {
					id: entry.id,
					islandKey,
					breadcrumbs: entry.breadcrumbs,
					isBlocking: false,
					source: null,
					topbar: null,
					rails: NO_RAILS,
				}
				const sourced: Step =
					entry.hasSource && model.shell.sources._tag === "Idle"
						? foldShell(
								{ ...model, page },
								Shell.Message.RequestedSources({ isRefresh: false }),
								entries,
							)
						: stay({ ...model, page })
				return andThen(sourced, (next) =>
					stay(next, isNewOrg ? [run("ReleaseReads", scopeReadsTo(orgId))] : []),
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
export const settle = (entries: ReadonlyArray<NativePageEntry>) =>
	sequence(
		followRedirects(entries),
		loadCustomerStep,
		loadShell(entries),
		loadPage(entries),
		syncSessionTimeRange,
	)

/** Whether the customer's access settled enough to remember. */
export { accessOf }

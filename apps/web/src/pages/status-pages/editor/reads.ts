/**
 * What the editor reads off its props, queries and Model together: the page as the last write left
 * it, the components in their unsaved order, the grants, where visitors read the page.
 */
import type { StatusPageComponentId, StatusPageId } from "@maple/domain"
import type {
	StatusPageConfig,
	V2StatusPage,
	V2StatusPageComponent,
	V2StatusPageCustomDomain,
	V2StatusPageIncident,
	V2UptimeMonitor,
} from "@maple/domain/http/v2"
import type { StatusPageDayBar } from "@maple/domain/status-page"
import * as Policy from "@maple/domain/policy"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option, Order } from "effect"
import { AsyncResult } from "effect/reactivity"
import { isSameSettings, type SettingsForm, settingsFormOf } from "../model/shared/form"
import { canonicalUrl, pageIdFromUrl } from "../api"
import type { EditorProps, EditorQueries } from "./def"
import { type EditorLocation, resolveView } from "./location"
import type { EditorModel } from "./model"

/** The Model, props and query results together, as `$` in `update` and `h` with the Model in `view`. */
export type Ctx = Readonly<{ model: EditorModel; props: EditorProps; queries: EditorQueries }>

type Result<A> = AsyncResult.AsyncResult<A, LoadFailure>

const valueOf = <A>(result: Result<A>): Option.Option<A> =>
	AsyncResult.isSuccess(result) ? Option.some(result.value) : Option.none()

/** The read's failure, a defect included; none while it loads or once it answered. */
export const failureOf = <A>(result: Result<A>): Option.Option<LoadFailure> =>
	AsyncResult.matchWithError(result, {
		onInitial: () => Option.none(),
		onError: (failure) => Option.some(failure),
		onDefect: (defect) => Option.some(toLoadFailure(defect)),
		onSuccess: () => Option.none(),
	})

/** Whether the read answered and is not on its way again. */
export const isFresh = <A>(result: Result<A>): boolean => AsyncResult.isSuccess(result) && !result.waiting

export const pageIdOf = (c: Pick<Ctx, "props">): StatusPageId | null =>
	Option.getOrNull(pageIdFromUrl(c.props.pageId))

export const locationOf = (c: Pick<Ctx, "props">): EditorLocation => resolveView(c.props.search)

export const pageOf = (c: Ctx): Option.Option<V2StatusPage> =>
	c.model.savedPage === null ? valueOf(c.queries.page) : Option.some(c.model.savedPage)

export const componentsOf = (c: Ctx): ReadonlyArray<V2StatusPageComponent> =>
	c.model.savedComponents ?? Option.getOrElse(valueOf(c.queries.components), () => [])

/**
 * The components as Monitors lists them: in the order waiting on Save, else as saved. One added
 * since that order was set goes last, where the server puts it.
 */
export const listedComponentsOf = (c: Ctx): ReadonlyArray<V2StatusPageComponent> => {
	const order = c.model.pendingOrder
	if (order === null) return componentsOf(c)
	const rank = (component: V2StatusPageComponent): number => {
		const index = order.indexOf(component.id)
		return index === -1 ? order.length : index
	}
	return Arr.sort(componentsOf(c), Order.mapInput(Order.Number, rank))
}

export const incidentsOf = (c: Ctx): ReadonlyArray<V2StatusPageIncident> => {
	const read = Option.getOrElse(valueOf(c.queries.incidents), () => [])
	const created = c.model.createdIncident
	// A just-created incident leads the list until the read brings it.
	return created === null ||
		!AsyncResult.isSuccess(c.queries.incidents) ||
		Arr.some(read, (row) => row.id === created.id)
		? read
		: [created, ...read]
}

/** The monitors read and those created since, each once. */
export const monitorsOf = (c: Ctx): ReadonlyArray<V2UptimeMonitor> =>
	Arr.dedupeWith(
		[...Option.getOrElse(valueOf(c.queries.monitors), () => []), ...c.model.createdMonitors],
		(a, b) => a.id === b.id,
	)

export const customDomainOf = (c: Ctx): Option.Option<V2StatusPageCustomDomain> =>
	c.model.savedDomain === null ? valueOf(c.queries.customDomain) : Option.some(c.model.savedDomain)

export const configOf = (c: Ctx): Option.Option<StatusPageConfig> => valueOf(c.queries.config)

/** The bars the page serves for a component; none on a draft, whose bars follow its current monitor. */
export const servedDaysOf = (c: Ctx, componentId: StatusPageComponentId): ReadonlyArray<StatusPageDayBar> =>
	Option.match(pageOf(c), { onNone: () => true, onSome: (page) => page.draft })
		? []
		: Option.match(valueOf(c.queries.view), {
				onNone: () => [],
				onSome: (view) =>
					Option.match(
						Arr.findFirst(view.components, (component) => component.id === componentId),
						{ onNone: () => [], onSome: (component) => component.days },
					),
			})

/** Statuses need monitors and incidents with the components: before all three land, a monitored component would read operational. */
export const statusReadsReady = (c: Ctx): boolean =>
	AsyncResult.isSuccess(c.queries.components) &&
	AsyncResult.isSuccess(c.queries.monitors) &&
	AsyncResult.isSuccess(c.queries.incidents)

/** The first of the statuses' reads that failed. */
export const statusReadsFailure = (c: Ctx): Option.Option<LoadFailure> =>
	failureOf(c.queries.components).pipe(
		Option.orElse(() => failureOf(c.queries.monitors)),
		Option.orElse(() => failureOf(c.queries.incidents)),
	)

export const statusReadsFailed = (c: Ctx): boolean => Option.isSome(statusReadsFailure(c))

// GRANTS

/** Self-hosted mode has no session and holds every permission; unknown grants are none. */
export const grantsOf = (c: Pick<Ctx, "props" | "queries">): ReadonlyArray<Policy.Permission> =>
	!c.props.context.requiresSession
		? Policy.allPermissions
		: AsyncResult.isSuccess(c.queries.grants)
			? (c.queries.grants.value ?? [])
			: []

/** The grants as the kit's gated controls read them. */
export const grantsModel = (c: Pick<Ctx, "props" | "queries">) => ({ grants: grantsOf(c) })

/** The viewer may change what this page edits (`status_pages:edit`). */
export const canManage = (c: Pick<Ctx, "props" | "queries">): boolean =>
	Policy.can(grantsOf(c), "status_pages:edit")

/** The viewer may change who can read the page, its password included (`status_pages:access`). */
export const canChangeAccess = (c: Pick<Ctx, "props" | "queries">): boolean =>
	Policy.can(grantsOf(c), "status_pages:access")

/** The viewer may rotate or revoke the break-glass token (`status_pages:break_glass`). */
export const canBreakGlass = (c: Pick<Ctx, "props" | "queries">): boolean =>
	Policy.can(grantsOf(c), "status_pages:break_glass")

// SETTINGS AND ADDRESS

/** What the settings form shows: the edits, else the saved page. */
export const settingsOf = (c: Ctx): Option.Option<SettingsForm> =>
	c.model.settingsEdits === null
		? Option.map(pageOf(c), settingsFormOf)
		: Option.some(c.model.settingsEdits)

export const isSettingsDirty = (c: Ctx): boolean => {
	const edits = c.model.settingsEdits
	return (
		edits !== null &&
		Option.match(pageOf(c), {
			onNone: () => false,
			onSome: (page) => !isSameSettings(edits, settingsFormOf(page)),
		})
	)
}

/** The custom domain serving the page, once it is active. */
export const activeCustomDomain = (c: Ctx): string | null =>
	Option.match(customDomainOf(c), {
		onNone: () => null,
		onSome: (domain) => (domain.status === "active" ? domain.hostname : null),
	})

export const orgKeyOf = (c: Pick<Ctx, "model">): Option.Option<string> => Option.fromNullOr(c.model.orgKey)

/**
 * Where visitors read the page: its active custom domain, else its Maple address; null with neither,
 * none while the org key of the Maple address is still being derived.
 */
export const pageUrlOf = (c: Ctx, page: Pick<V2StatusPage, "slug">): Option.Option<string | null> =>
	canonicalUrl(c.model.publicBaseUrl, orgKeyOf(c), page.slug, activeCustomDomain(c))

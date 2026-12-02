// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Dependencies page's reads as the views see them: what to draw, the grants, the clock. */
import * as Policy from "@maple/domain/policy"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import * as Field from "@maple/views/kit/Field"
import { AsyncResult } from "effect/reactivity"
import {
	routeOf,
	type DependenciesModel,
	type DependenciesProps,
	type PageState,
	type ViewState,
} from "./model"
import { PAGE_ROWS } from "./derive"

type Result<A> = AsyncResult.AsyncResult<A, LoadFailure>

/** What the page reads; the grants only where a session decides them. */
export type Reads = Readonly<{
	clock: AsyncResult.AsyncResult<number, never>
	grants: AsyncResult.AsyncResult<ReadonlyArray<Policy.Permission> | null, never>
	repositories: Result<{ readonly repositories: ViewState["repositories"] }>
	findings: Result<{
		readonly findings: ViewState["findings"]
		readonly production: Extract<PageState, { _tag: "Ready" }>["production"]
	}>
}>

export const initialModel: DependenciesModel = {
	statusFilter: "open",
	expandedPackages: [],
	fullPackages: [],
	shownRows: PAGE_ROWS,
	requestingScans: [],
	pendingScans: [],
	selectedId: null,
	isSheetOpen: false,
	reason: Field.init(),
	isReasonSubmitted: false,
	savingStatus: null,
}

const failureOf = <A>(result: Result<A>): LoadFailure | null =>
	AsyncResult.matchWithError(result, {
		onInitial: () => null,
		onSuccess: () => null,
		onError: (error): LoadFailure | null => error,
		onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
	})

const valueOf = <A>(result: Result<A>): A | null => (AsyncResult.isSuccess(result) ? result.value : null)

/** Either read failing fails the tab; it shows once both are in. A refresh keeps the last answer. */
export const pageStateOf = (reads: Reads): PageState => {
	const failure = failureOf(reads.repositories) ?? failureOf(reads.findings)
	if (failure !== null) return { _tag: "Failed", failure }
	const repositories = valueOf(reads.repositories)
	const findings = valueOf(reads.findings)
	if (repositories === null || findings === null) return { _tag: "Loading" }
	if (repositories.repositories.length === 0) return { _tag: "NotConnected" }
	return {
		_tag: "Ready",
		repositories: repositories.repositories,
		findings: findings.findings,
		production: findings.production,
	}
}

/** The viewer's grants: every one outside a session, none until the session answers. */
export const grantsOf = (props: DependenciesProps, reads: Reads): ReadonlyArray<Policy.Permission> => {
	if (!props.context.requiresSession) return Policy.allPermissions
	return AsyncResult.isSuccess(reads.grants) ? (reads.grants.value ?? []) : []
}

export const nowOf = (reads: Reads): number => (AsyncResult.isSuccess(reads.clock) ? reads.clock.value : 0)

/** The page's state, the reads and the URL's scope as one value for the views. */
export const viewStateOf = (model: DependenciesModel, props: DependenciesProps, reads: Reads): ViewState => ({
	...model,
	...routeOf(props.search),
	nowMs: nowOf(reads),
	grants: grantsOf(props, reads),
	repositories: valueOf(reads.repositories)?.repositories ?? [],
	findings: valueOf(reads.findings)?.findings ?? [],
})

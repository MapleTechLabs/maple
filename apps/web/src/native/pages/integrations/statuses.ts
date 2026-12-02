// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The hub's queries as the Foldkit hub's `Statuses`: the overviews, rows and header badges are pure
 * functions over those slots (`hub-rows.ts`, each provider's `overview`), shared by both pages.
 */
import * as Policy from "@maple/domain/policy"
import type { Keyed } from "@maple/views/data/keyed"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as AsyncData from "@maple/views/data/async-data"
import type { HubState } from "../../../page/integrations/hub-rows"
import type { Statuses } from "../../../page/integrations/model"

type Result<A> = AsyncResult.AsyncResult<A, LoadFailure>

/** A failure with the data an earlier answer left, as `Stale`; else a plain `Failure`. */
const failed = <A>(error: LoadFailure, previous: Option.Option<A>): AsyncData.AsyncData<A, LoadFailure> =>
	Option.match(previous, {
		onNone: () => AsyncData.Failure({ error }),
		onSome: (data) => AsyncData.Stale({ data, error }),
	})

/** One query's state as a `Keyed` slot: not yet asked or in flight is `Loading`, a re-read `Refreshing`. */
export const keyedOf = <A>(result: Result<A>): Keyed<A, LoadFailure> => ({
	key: null,
	data: AsyncResult.matchWithError(result, {
		onInitial: (): AsyncData.AsyncData<A, LoadFailure> => AsyncData.Loading(),
		onError: (error, failure) =>
			failed(
				error,
				Option.map(failure.previousSuccess, (s) => s.value),
			),
		onDefect: (defect, failure) =>
			failed(
				toLoadFailure(defect),
				Option.map(failure.previousSuccess, (s) => s.value),
			),
		onSuccess: ({ value, waiting }) =>
			waiting ? AsyncData.Refreshing({ data: value }) : AsyncData.Success({ data: value }),
	}),
})

/** The status queries as the component reads them, one per `Statuses` slot. */
export type StatusResults = { readonly [K in keyof Statuses]: Result<SlotValue<K>> }
type SlotValue<K extends keyof Statuses> = Statuses[K] extends Keyed<infer A, LoadFailure> ? A : never

export const statusesOf = (results: StatusResults): Statuses => ({
	cloudflare: keyedOf(results.cloudflare),
	railway: keyedOf(results.railway),
	vercel: keyedOf(results.vercel),
	planetscale: keyedOf(results.planetscale),
	planetscaleDatabases: keyedOf(results.planetscaleDatabases),
	gcp: keyedOf(results.gcp),
	aws: keyedOf(results.aws),
	supabase: keyedOf(results.supabase),
	linear: keyedOf(results.linear),
	github: keyedOf(results.github),
	searchConsole: keyedOf(results.searchConsole),
	fleet: keyedOf(results.fleet),
	chat: keyedOf(results.chat),
	scrapeTargets: keyedOf(results.scrapeTargets),
	dataSources: keyedOf(results.dataSources),
})

/** The viewer's grants: every permission without a session, else the session's once it answers. */
export const grantsOf = (
	requiresSession: boolean,
	grants: AsyncResult.AsyncResult<ReadonlyArray<Policy.Permission> | null>,
): ReadonlyArray<Policy.Permission> =>
	!requiresSession ? Policy.allPermissions : AsyncResult.isSuccess(grants) ? (grants.value ?? []) : []

/** The `dataSources` flag: always on without a session, else the org's once read (off until then). */
export const hasDataSourcesOf = (requiresSession: boolean, flag: AsyncResult.AsyncResult<boolean>): boolean =>
	!requiresSession || (AsyncResult.isSuccess(flag) && flag.value)

export const hubStateOf = (fields: HubState): HubState => fields

import type { CurrentTenant } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import {
	Context,
	Deferred,
	Effect,
	Layer,
	Option,
	Predicate,
	Schedule,
	type Scope,
	SynchronizedRef,
} from "effect"
import { MapleApiClient } from "../platform/api-clients"
import { SessionBearer } from "../platform/session-bearer"

type Tenant = CurrentTenant.SessionTenantResponse
type Entry<E> = Readonly<{ token: Option.Option<string>; result: Deferred.Deferred<Tenant, E> }>
type SessionError = Effect.Error<ReturnType<MapleApiClient["Service"]["auth"]["session"]>>

const sameToken = (a: Option.Option<string>, b: Option.Option<string>): boolean =>
	Option.getOrNull(a) === Option.getOrNull(b)

/**
 * One read per session token, shared by every reader. A failed read is dropped once it settles,
 * so the next reader asks again rather than keeping the failure until the token renews.
 */
export const makeSessionTenantCache = <E>(
	fetchTenant: Effect.Effect<Tenant, E>,
	token: Effect.Effect<Option.Option<string>>,
): Effect.Effect<{ readonly get: Effect.Effect<Tenant, E> }, never, Scope.Scope> =>
	Effect.gen(function* () {
		const scope = yield* Effect.scope
		const current = yield* SynchronizedRef.make(Option.none<Entry<E>>())

		const dropIfCurrent = (result: Entry<E>["result"]) =>
			SynchronizedRef.update(current, (existing) =>
				Option.isSome(existing) && existing.value.result === result ? Option.none() : existing,
			)

		const entryFor = (forToken: Option.Option<string>) =>
			SynchronizedRef.modifyEffect(current, (existing) => {
				if (Option.isSome(existing) && sameToken(existing.value.token, forToken))
					return Effect.succeed([existing.value, existing] as const)
				return Effect.gen(function* () {
					const result = yield* Deferred.make<Tenant, E>()
					const read = fetchTenant.pipe(Effect.onError(() => dropIfCurrent(result)))
					yield* Effect.forkIn(Deferred.complete(result, read), scope)
					const entry: Entry<E> = { token: forToken, result }
					return [entry, Option.some(entry)] as const
				})
			})

		return {
			get: Effect.flatMap(token, (forToken) =>
				Effect.flatMap(entryFor(forToken), (entry) => Deferred.await(entry.result)),
			),
		}
	})

/**
 * `retainedQuery("auth", "session", {})`: one `GET /api/auth/session` per session token, shared by
 * every reader (the shell's tenant lookup, the alerts pages' admin check).
 */
export class SessionTenant extends Context.Service<
	SessionTenant,
	{ readonly get: Effect.Effect<Tenant, SessionError> }
>()("@maple/web/SessionTenant") {
	static readonly layer = Layer.effect(
		this,
		Effect.gen(function* () {
			const client = yield* MapleApiClient
			const bearer = yield* SessionBearer
			return yield* makeSessionTenantCache(client.auth.session(), bearer.token)
		}),
	).pipe(Layer.provide([MapleApiClient.layer, SessionBearer.layer]))
}

/** Signed out or refused the org: asking again cannot change the answer. */
const isSettledRefusal = (error: unknown): boolean =>
	Predicate.isTagged(error, "@maple/http/errors/UnauthorizedError") ||
	Predicate.isTagged(error, "@maple/http/errors/OrganizationAccessDeniedError")

/** A transient failure is asked again twice, so one blip does not decide the page. */
const SESSION_RETRY = {
	schedule: Schedule.exponential("400 millis"),
	times: 2,
	while: (error: unknown) => !isSettledRefusal(error),
}

/**
 * Every permission the session holds (a custom role's included), or `null` when the session could
 * not be read: not yet known, which a page must not take for a denial.
 */
export const sessionGrantsOf = <E, R>(
	read: Effect.Effect<Tenant, E, R>,
): Effect.Effect<ReadonlyArray<Policy.Permission> | null, never, R> =>
	read.pipe(
		Effect.retry(SESSION_RETRY),
		Effect.map((session): ReadonlyArray<Policy.Permission> | null => session.permissions),
		Effect.orElseSucceed(() => null),
	)

/** {@link sessionGrantsOf} the shared session read. */
export const readSessionGrants: Effect.Effect<ReadonlyArray<Policy.Permission> | null, never, SessionTenant> =
	sessionGrantsOf(
		Effect.gen(function* () {
			return yield* (yield* SessionTenant).get
		}),
	)

/** {@link readSessionGrants} with a failed read as no grants, for callers that read `[]` as unknown. */
export const readGrants: Effect.Effect<ReadonlyArray<Policy.Permission>, never, SessionTenant> = Effect.map(
	readSessionGrants,
	(grants) => grants ?? [],
)

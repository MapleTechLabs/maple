import {
	Number as Num,
	Clock,
	Context,
	Effect,
	Layer,
	Option,
	Predicate,
	Ref,
	Schema,
	String as Str,
} from "effect"
import { IntegrationsNotConnectedError } from "@maple/domain/http"
import { requestKey, type RequestKey } from "@maple/views/data/request-key"
import { MapleInternalApiClient } from "../platform/api-clients"

// The commit SHA hover card: its state machine (arm, lookup, settle), the body it renders once the
// lookup settles, and the lookup itself.

/** A full 40-hex git SHA: only those open a card and reach the VCS endpoint. */
export const isResolvableSha = (sha: string): boolean => /^[0-9a-f]{40}$/i.test(sha)

/** `firstLine`: a commit message's subject, trimmed. */
export const firstLine = (message: string): string =>
	Str.trim(
		Option.match(Str.indexOf("\n")(message), {
			onNone: () => message,
			onSome: (index) => Str.slice(0, index)(message),
		}),
	)

export const CommitDetail = Schema.Struct({
	provider: Schema.String,
	sha: Schema.String,
	message: Schema.String,
	authorName: Schema.NullOr(Schema.String),
	authorLogin: Schema.NullOr(Schema.String),
	authorAvatarUrl: Schema.NullOr(Schema.String),
	committedAt: Schema.Number,
	htmlUrl: Schema.String,
	repoFullName: Schema.String,
})

export type CommitDetail = typeof CommitDetail.Type

/** A failed lookup keeps its error tag (`describeError`). */
export const CommitFailure = Schema.Struct({ tag: Schema.String })

export type CommitFailure = typeof CommitFailure.Type

const errorTag = (error: unknown): string =>
	Predicate.hasProperty(error, "_tag") && typeof error._tag === "string" ? error._tag : ""

/** Several commits' query key (deduped, sorted, comma-joined). */
export const commitDetailsKey = (orgId: string, shasKey: string): RequestKey =>
	requestKey(orgId, "vcsCommitDetails", { shas: shasKey })

/** How long an org stays "no repository connected" after its 409 before a lookup asks again. */
const NOT_CONNECTED_TTL_MS = 300_000

/** Orgs a lookup found without a connected repository, each until its memo runs out. */
export class CommitLookupMemo extends Context.Service<
	CommitLookupMemo,
	Ref.Ref<ReadonlyMap<string, number>>
>()("@maple/web/CommitLookupMemo") {
	static readonly layer = Layer.effect(this, Ref.make<ReadonlyMap<string, number>>(new Map()))
}

const isNotConnected = (error: unknown): boolean =>
	Str.endsWith("IntegrationsNotConnectedError")(errorTag(error))

/**
 * Once a lookup learns the org has no repository connected, later lookups answer from that memo for
 * its TTL (counted from the 409, not from each check) instead of sending another request. A refresh
 * always asks.
 */
const unlessNotConnected = <A, E, R>(orgId: string, lookup: Effect.Effect<A, E, R>, refresh: boolean) =>
	Effect.gen(function* () {
		const memo = yield* CommitLookupMemo
		const nowMs = yield* Clock.currentTimeMillis
		const until = (yield* Ref.get(memo)).get(orgId)
		if (!refresh && until !== undefined && nowMs < until)
			return yield* new IntegrationsNotConnectedError({ message: "No repository is connected" })
		return yield* lookup.pipe(
			Effect.tapError((error) =>
				isNotConnected(error)
					? Ref.update(
							memo,
							(orgs) => new Map([...orgs, [orgId, Num.sum(nowMs, NOT_CONNECTED_TTL_MS)]]),
						)
					: Effect.void,
			),
		)
	})

/** `integrations.vcsCommitDetail`, unless the org is known to have no repository connected. */
export const readCommitDetail = (orgId: string, sha: string, refresh = false) =>
	Effect.flatMap(Effect.service(MapleInternalApiClient), (client) =>
		unlessNotConnected(orgId, client.integrations.vcsCommitDetail({ params: { sha } }), refresh),
	)

/** `integrations.vcsCommitDetails` for several commits, unless the org has no repository connected. */
export const readCommitDetails = (orgId: string, shas: string, refresh = false) =>
	Effect.flatMap(Effect.service(MapleInternalApiClient), (client) =>
		unlessNotConnected(orgId, client.integrations.vcsCommitDetails({ query: { shas } }), refresh),
	)

/** One commit's lookup, as the hover card reads it. */
export const loadCommitDetail = (orgId: string, sha: string, refresh = false) =>
	Effect.mapBoth(readCommitDetail(orgId, sha, refresh), {
		onSuccess: (commit) => ({
			provider: commit.provider,
			sha: commit.sha,
			message: commit.message,
			authorName: commit.authorName,
			authorLogin: commit.authorLogin,
			authorAvatarUrl: commit.authorAvatarUrl,
			committedAt: commit.committedAt,
			htmlUrl: commit.htmlUrl,
			repoFullName: commit.repoFullName,
		}),
		onFailure: (error): CommitFailure => ({ tag: errorTag(error) }),
	})

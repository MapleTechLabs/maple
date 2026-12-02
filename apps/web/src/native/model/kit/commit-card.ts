import { Effect, Predicate, Schema, String as Str, Option } from "effect"
import {
	IntegrationsNotConnectedError,
	VcsCommitDetailResponse,
	VcsCommitDetailsResponse,
} from "@maple/domain/http"
import { IdleTtl } from "../../../data/idle-ttl"
import { ReadCache } from "../../../data/read-cache"
import { orgOfKey, requestKey, type RequestKey } from "@maple/views/data/request-key"
import { MapleInternalApiClient } from "../../../platform/api-clients"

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

/** One commit's cache key: every page reading one commit shares its read. */
export const commitDetailKey = (orgId: string, sha: string): RequestKey =>
	requestKey(orgId, "vcsCommitDetail", { sha })

/** Several commits' cache key (deduped, sorted, comma-joined). */
export const commitDetailsKey = (orgId: string, shasKey: string): RequestKey =>
	requestKey(orgId, "vcsCommitDetails", { shas: shasKey })

/** An org with no repository connected: every commit lookup answers the same 409. */
const notConnectedKey = (orgId: string): RequestKey => requestKey(orgId, "vcsNotConnected", {})

const NotConnected = Schema.Literal(true)

const isNotConnected = (error: unknown): boolean =>
	Str.endsWith("IntegrationsNotConnectedError")(errorTag(error))

/**
 * Once a lookup learns the org has no repository connected, later lookups answer from that memo for
 * its TTL (counted from the 409, not from each check) instead of sending another request. A refresh
 * always asks.
 */
const unlessNotConnected = <A, E, R>(key: RequestKey, lookup: Effect.Effect<A, E, R>, refresh = false) =>
	Effect.gen(function* () {
		const cache = yield* ReadCache
		const memoKey = notConnectedKey(orgOfKey(key))
		const memo = refresh ? Option.none() : yield* cache.peek(memoKey, NotConnected)
		if (Option.isSome(memo))
			return yield* new IntegrationsNotConnectedError({ message: "No repository is connected" })
		return yield* lookup.pipe(
			Effect.tapError((error) =>
				isNotConnected(error)
					? cache.read(
							{
								key: memoKey,
								idleTtlMs: IdleTtl.commitDetail,
								schema: NotConnected,
								refresh: true,
							},
							Effect.succeed(true as const),
						)
					: Effect.void,
			),
		)
	})

/** `integrations.vcsCommitDetail` through the read cache, under `commitDetailKey`. */
export const readCommitDetail = (key: RequestKey, sha: string) =>
	Effect.gen(function* () {
		const cache = yield* ReadCache
		const client = yield* MapleInternalApiClient
		return yield* unlessNotConnected(
			key,
			cache.read(
				{ key, idleTtlMs: IdleTtl.commitDetail, schema: VcsCommitDetailResponse },
				client.integrations.vcsCommitDetail({ params: { sha } }),
			),
		)
	})

/** `integrations.vcsCommitDetails` through the read cache, under `commitDetailsKey`. */
export const readCommitDetails = (key: RequestKey, shas: string, refresh = false) =>
	Effect.gen(function* () {
		const cache = yield* ReadCache
		const client = yield* MapleInternalApiClient
		return yield* unlessNotConnected(
			key,
			cache.read(
				{ key, idleTtlMs: IdleTtl.commitDetail, schema: VcsCommitDetailsResponse, refresh },
				client.integrations.vcsCommitDetails({ query: { shas } }),
			),
			refresh,
		)
	})

/** One commit's lookup, as the hover card reads it. */
export const loadCommitDetail = (key: RequestKey, sha: string) =>
	Effect.gen(function* () {
		const commit = yield* readCommitDetail(key, sha)
		return {
			provider: commit.provider,
			sha: commit.sha,
			message: commit.message,
			authorName: commit.authorName,
			authorLogin: commit.authorLogin,
			authorAvatarUrl: commit.authorAvatarUrl,
			committedAt: commit.committedAt,
			htmlUrl: commit.htmlUrl,
			repoFullName: commit.repoFullName,
		}
	}).pipe(
		Effect.mapError((error): CommitFailure => ({ tag: errorTag(error) })),
		Effect.result,
	)

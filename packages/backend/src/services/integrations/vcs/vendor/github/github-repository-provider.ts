import {
	type BranchUpsertInput,
	type CommitUpsertInput,
	type GitCommitSha,
	type RepoUpsertInput,
	type VcsInstallation,
	type VcsRepositoryRef,
} from "@maple/domain/http"
import {
	DateTime,
	Number as N,
	Clock,
	type Context,
	Effect,
	Option,
	String as Str,
	Array as Arr,
} from "effect"
import type { VcsProviderClient } from "@maple/backend/services/integrations/vcs/VcsProviderClient"
import { type GithubApiCommit, type GithubAppClient } from "./GithubAppClient"
import { timestampMs } from "@maple/backend/platform/time"
import { toVcsError, toVcsCommitError } from "./github-provider-errors"
import { finiteOrNull, githubAvatarUrl } from "./github-provider-values"

const normalizeFetchedCommit = (commit: GithubApiCommit, now: number): CommitUpsertInput => {
	const authoredAt = commit.commit.author?.date
		? finiteOrNull(timestampMs(commit.commit.author.date))
		: null
	const committedAt = commit.commit.committer?.date
		? finiteOrNull(timestampMs(commit.commit.committer.date))
		: null
	return {
		sha: commit.sha,
		message: commit.commit.message,
		authorName: commit.commit.author?.name ?? null,
		authorEmail: commit.commit.author?.email ?? null,
		authorLogin: commit.author?.login ?? null,
		// REST commits normally carry the user's `avatar_url`; fall back to the
		// login-derived avatar for the (rare) case the field is absent.
		authorAvatarUrl:
			commit.author?.avatar_url ?? githubAvatarUrl(commit.html_url, commit.author?.login ?? null),
		authoredAt,
		committedAt: committedAt ?? authoredAt ?? now,
		htmlUrl: commit.html_url,
	}
}

export const makeRepositoryProvider = (client: Context.Service.Shape<typeof GithubAppClient>) => {
	const fetchRepositories = (installation: VcsInstallation) =>
		client.listInstallationRepositories(installation.externalInstallationId).pipe(
			Effect.mapBoth({
				onSuccess: (repos): ReadonlyArray<RepoUpsertInput> =>
					Arr.map(repos, (r) => ({
						externalRepoId: String(r.id),
						owner: r.owner.login,
						name: r.name,
						fullName: r.full_name,
						defaultBranch: r.default_branch ?? "main",
						htmlUrl: r.html_url,
						isPrivate: r.private,
						isArchived: r.archived ?? false,
					})),
				onFailure: toVcsError,
			}),
		)

	const fetchCommits = (
		installation: VcsInstallation,
		repo: VcsRepositoryRef,
		opts: { readonly sinceMs: number; readonly untilMs?: number; readonly branch: string },
	) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis
			// GitHub's `since`/`until` filter by *committer* date (matching the
			// port's "committed since" contract) — a GitHub specific that stays here.
			const result = yield* client
				.listCommits(installation.externalInstallationId, repo.owner, repo.name, {
					sha: opts.branch,
					sinceIso: DateTime.formatIso(DateTime.makeUnsafe(opts.sinceMs)),
					...(!(opts.untilMs === undefined)
						? {
								untilIso: DateTime.formatIso(DateTime.makeUnsafe(opts.untilMs)),
							}
						: undefined),
				})
				.pipe(Effect.mapError(toVcsCommitError))
			const normalized = Arr.map(result.commits, (c) => normalizeFetchedCommit(c, now))
			if (result.complete) return { commits: normalized }
			// Cut short mid-walk (throttled, or at the per-invocation page budget):
			// resume from the oldest committer-date we got (a stable watermark —
			// re-fetching only the boundary, idempotently). A page-budget stop
			// continues immediately (no wait); a rate limit waits out its reset.
			// SAFE ONLY because GitHub's listing is newest-first, so a truncated
			// page is the descending-committer-date prefix of the window — `Math.min`
			// is order-agnostic, but the *coverage* of the truncated page is not.
			// See the ordering contract on `VcsProviderClient.fetchCommits`.
			const oldestMs =
				normalized.length > 0
					? Arr.reduce(normalized, Number.POSITIVE_INFINITY, (min, c) => N.min(min, c.committedAt))
					: (opts.untilMs ?? now)
			return {
				commits: normalized,
				next: {
					untilMs: oldestMs,
					reason: result.reason,
					retryAfterSeconds: result.reason === "rate-limited" ? result.retryAfterSeconds : 0,
				},
			}
		})

	const fetchCommit = (installation: VcsInstallation, repo: VcsRepositoryRef, sha: GitCommitSha) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis
			return yield* client
				.getCommit(installation.externalInstallationId, repo.owner, repo.name, sha)
				.pipe(
					// The client answers none for a SHA this repo lacks (404) or that names
					// nothing (422): "look in the next repo", not a failure.
					Effect.mapBoth({
						onSuccess: Option.map((commit) => normalizeFetchedCommit(commit, now)),
						onFailure: toVcsCommitError,
					}),
				)
		})

	const fetchBranches = (installation: VcsInstallation, repo: VcsRepositoryRef) =>
		client.listBranches(installation.externalInstallationId, repo.owner, repo.name).pipe(
			Effect.mapBoth({
				onSuccess: (result): { branches: ReadonlyArray<BranchUpsertInput>; truncated: boolean } => ({
					// Names + head only — which branch is "default" is the repo layer's
					// concern (a display hint it derives from the repo's defaultBranch).
					branches: Arr.map(result.branches, (b) => ({
						name: b.name,
						headSha: b.commit.sha,
					})),
					truncated: result.truncated,
				}),
				onFailure: toVcsError,
			}),
		)

	const searchCode: VcsProviderClient["searchCode"] = (installation, repo, query, opts) =>
		client
			.searchCode(
				installation.externalInstallationId,
				repo.owner,
				repo.name,
				query,
				opts.path,
				opts.limit,
			)
			.pipe(
				Effect.mapBoth({
					onSuccess: (result) =>
						Arr.map(result.items, (item) => ({
							path: item.path,
							sha: item.sha,
							htmlUrl: item.html_url,
							snippets: Arr.map(item.text_matches ?? [], (match) => match.fragment),
						})),
					onFailure: toVcsError,
				}),
			)

	const fetchSourceFile: VcsProviderClient["fetchSourceFile"] = (installation, repo, path, ref) =>
		client.getSourceFile(installation.externalInstallationId, repo.owner, repo.name, path, ref).pipe(
			Effect.mapBoth({
				onSuccess: Option.map((file) => ({
					path: file.path,
					sha: file.sha,
					htmlUrl: file.html_url ?? `${repo.owner}/${repo.name}/${file.path}`,
					size: file.size,
					content:
						file.encoding === "base64"
							? Buffer.from(Str.replace(/\s/g, "")(file.content), "base64").toString("utf8")
							: file.content,
				})),
				onFailure: toVcsCommitError,
			}),
		)

	const fetchTreeFiles: VcsProviderClient["fetchTreeFiles"] = (installation, repo, commitSha) =>
		client.getRecursiveTree(installation.externalInstallationId, repo.owner, repo.name, commitSha).pipe(
			Effect.mapBoth({
				onSuccess: (listing) => ({
					truncated: listing.truncated,
					files: Arr.flatMap(listing.tree, (entry) =>
						entry.type === "blob"
							? [{ path: entry.path, sha: entry.sha, size: entry.size ?? 0 }]
							: [],
					),
				}),
				onFailure: toVcsCommitError,
			}),
		)

	const fetchBlobText: VcsProviderClient["fetchBlobText"] = (installation, repo, blobSha, maxBytes) =>
		client
			.getBlobText(installation.externalInstallationId, repo.owner, repo.name, blobSha, maxBytes)
			.pipe(Effect.mapError(toVcsCommitError))

	const resolveRef: VcsProviderClient["resolveRef"] = (installation, repo, ref) =>
		client.getCommit(installation.externalInstallationId, repo.owner, repo.name, ref).pipe(
			// None when the ref is absent (404) or parses but names nothing (422).
			Effect.mapBoth({
				onSuccess: Option.map((commit) => commit.sha),
				onFailure: toVcsCommitError,
			}),
		)

	// GitHub's `size` is KiB of the packed repository.
	const repositorySizeBytes: VcsProviderClient["repositorySizeBytes"] = (installation, repo) =>
		client
			.getRepositorySizeKib(installation.externalInstallationId, repo.owner, repo.name)
			.pipe(Effect.mapBoth({ onSuccess: (kib) => N.multiply(kib, 1024), onFailure: toVcsCommitError }))

	const commitFiles: VcsProviderClient["commitFiles"] = (installation, repo, input) =>
		client
			.commitFiles(installation.externalInstallationId, repo.owner, repo.name, input)
			.pipe(Effect.mapError(toVcsError))

	const fetchCloneCredentials: VcsProviderClient["fetchCloneCredentials"] = (installation, repo) =>
		client
			.mintCloneCredentials(installation.externalInstallationId, repo.owner, repo.name)
			.pipe(Effect.mapError(toVcsCommitError))

	return {
		fetchRepositories,
		fetchCommits,
		fetchBranches,
		fetchCommit,
		commitFiles,
		searchCode,
		fetchSourceFile,
		resolveRef,
		fetchTreeFiles,
		fetchBlobText,
		repositorySizeBytes,
		fetchCloneCredentials,
	}
}

import {
	type PullRequestContext,
	type PullRequestFile,
	type PullRequestHead,
	type PullRequestReviewThread,
	type PullRequestSummary,
} from "@maple/domain/http"
import { type Context, Effect, Option, Array as Arr } from "effect"
import type {
	PullRequestDelta,
	VcsProviderClient,
} from "@maple/backend/services/integrations/vcs/VcsProviderClient"
import { type FileChange, rangeDiffPaths } from "@maple/backend/services/integrations/vcs/range-diff"
import {
	type GithubApiComparison as GithubComparison,
	type GithubApiPullRequest,
	type GithubAppClient,
	GithubAppError,
} from "./GithubAppClient"
import { timestampMs } from "@maple/backend/platform/time"
import { toVcsError } from "./github-provider-errors"
import { decodeGitShaOption } from "./github-provider-values"

export const makePullProvider = (client: Context.Service.Shape<typeof GithubAppClient>) => {
	// GitHub reports open/closed in `state` and merged-ness separately in
	// `merged_at`, so a merged PR arrives as `state: "closed"`. Collapsing the
	// two here is the same rule `mapPullRequest` applies to a webhook payload —
	// the port only ever speaks the three-way `PullRequestLinkState`.
	const normalizePullRequest = (pr: GithubApiPullRequest): PullRequestSummary => {
		const mergedAtMs = pr.merged_at === null ? null : timestampMs(pr.merged_at)
		const merged = mergedAtMs !== null && Number.isFinite(mergedAtMs)
		const updatedAtMs = timestampMs(pr.updated_at)
		return {
			number: pr.number,
			title: pr.title,
			url: pr.html_url,
			authorLogin: pr.user?.login ?? null,
			state: merged ? "merged" : pr.state === "closed" ? "closed" : "open",
			headRef: pr.head.ref,
			baseRef: pr.base.ref,
			isDraft: pr.draft ?? false,
			updatedAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : 0,
			mergedAtMs: merged ? mergedAtMs : null,
			mergeCommitSha: pr.merge_commit_sha,
		}
	}

	const fetchPullRequests: VcsProviderClient["fetchPullRequests"] = (installation, repo, opts) =>
		client
			.listPullRequests(
				installation.externalInstallationId,
				repo.owner,
				repo.name,
				opts.limit,
				opts.head,
				opts.state,
			)
			.pipe(
				Effect.mapBoth({
					onSuccess: (prs) => Arr.map(prs, normalizePullRequest),
					onFailure: toVcsError,
				}),
			)

	const fetchPullRequest: VcsProviderClient["fetchPullRequest"] = (installation, repo, number) =>
		client.getPullRequest(installation.externalInstallationId, repo.owner, repo.name, number).pipe(
			// The client already turns a 404 into `null` — no such PR in this
			// repo is an expected answer, not a failure.
			Effect.mapBoth({
				onSuccess: (pr) =>
					pr === null ? Option.none<PullRequestSummary>() : Option.some(normalizePullRequest(pr)),
				onFailure: toVcsError,
			}),
		)

	const normalizeFileStatus = (status: string): PullRequestFile["status"] => {
		switch (status) {
			case "added":
			case "modified":
			case "removed":
			case "renamed":
			case "copied":
			case "changed":
			case "unchanged":
				return status
			default:
				return "changed"
		}
	}

	const fetchPullRequestFiles: VcsProviderClient["fetchPullRequestFiles"] = (installation, repo, number) =>
		client.listPullRequestFiles(installation.externalInstallationId, repo.owner, repo.name, number).pipe(
			Effect.mapBoth({
				onSuccess: ({ files, truncated }) => ({
					files: Arr.map(files, (file): PullRequestFile => ({
						path: file.filename,
						previousPath: file.previous_filename ?? null,
						status: normalizeFileStatus(file.status),
						additions: file.additions,
						deletions: file.deletions,
						patch: file.patch ?? null,
					})),
					truncated,
				}),
				onFailure: toVcsError,
			}),
		)

	const fetchReviewThreads: VcsProviderClient["fetchReviewThreads"] = (installation, repo, number) =>
		client.listReviewThreads(installation.externalInstallationId, repo.owner, repo.name, number).pipe(
			Effect.mapBoth({
				onSuccess: (threads) =>
					Arr.map(threads, (thread): PullRequestReviewThread => ({
						id: thread.id,
						isResolved: thread.isResolved,
						...(thread.resolvedBy == null ? undefined : { resolvedBy: thread.resolvedBy.login }),
						...((thread.comments.totalCount ?? 0) > thread.comments.nodes.length
							? { commentsTruncated: true }
							: undefined),
						comments: Arr.map(thread.comments.nodes, (comment) => {
							const count = (content: string) =>
								Arr.findFirst(
									comment.reactionGroups ?? [],
									(group) => group.content === content,
								).pipe(
									Option.map((group) => group.reactors.totalCount),
									Option.getOrElse(() => 0),
								)
							return {
								commentId: comment.databaseId === null ? null : String(comment.databaseId),
								author: comment.author?.login ?? "(deleted user)",
								isBot: comment.author?.__typename === "Bot",
								body: comment.body,
								thumbsUp: count("THUMBS_UP"),
								thumbsDown: count("THUMBS_DOWN"),
							}
						}),
					})),
				onFailure: toVcsError,
			}),
		)

	// Needs `pull_requests: write`, like the comments it hides.
	const hideEarlierComments: VcsProviderClient["hideEarlierComments"] = (installation, repo, input) =>
		client
			.minimizeEarlierComments(
				installation.externalInstallationId,
				repo.owner,
				repo.name,
				input.number,
				input.prefix,
				input.keep,
			)
			.pipe(Effect.mapError(toVcsError))

	const resolveReviewThread: VcsProviderClient["resolveReviewThread"] = (installation, repo, input) =>
		client
			.replyToReviewComment(
				installation.externalInstallationId,
				repo.owner,
				repo.name,
				input.number,
				input.commentId,
				input.reply,
			)
			.pipe(
				Effect.andThen(
					client.resolveReviewThread(installation.externalInstallationId, input.threadId),
				),
				Effect.mapError(toVcsError),
			)

	const unresolveReviewThread: VcsProviderClient["unresolveReviewThread"] = (installation, repo, input) =>
		client
			.unresolveReviewThread(installation.externalInstallationId, input.threadId)
			.pipe(
				Effect.andThen(
					client.replyToReviewComment(
						installation.externalInstallationId,
						repo.owner,
						repo.name,
						input.number,
						input.commentId,
						input.reply,
					),
				),
				Effect.asVoid,
				Effect.mapError(toVcsError),
			)

	const fetchChangesSince: VcsProviderClient["fetchChangesSince"] = (installation, repo, input) => {
		const compare = (base: string, head: string) =>
			client.compareCommits(installation.externalInstallationId, repo.owner, repo.name, base, head)
		const changes = (comparison: GithubComparison): ReadonlyArray<FileChange> =>
			Arr.map(comparison.files ?? [], (file) => ({
				path: file.filename,
				status: file.status,
				previousPath: file.previous_filename,
				patch: file.patch,
			}))
		return compare(input.previousHead, input.head).pipe(
			Effect.flatMap((forward): Effect.Effect<PullRequestDelta, GithubAppError> => {
				// The earlier head is an ancestor: the three-dot diff is exactly what the push added.
				if (forward.status === "ahead" || forward.status === "identical")
					return Effect.succeed({
						rewritten: false,
						paths: forward.truncated
							? undefined
							: Arr.map(forward.files ?? [], (file) => file.filename),
					})
				// Rewritten history: the forward diff would carry everything the new base moved.
				// Diff each head against the base and keep the files whose change differs.
				const base = input.base
				if (base === undefined) return Effect.succeed({ rewritten: true, paths: undefined })
				return Effect.all([compare(base, input.previousHead), compare(base, input.head)], {
					concurrency: 2,
				}).pipe(
					Effect.map(([before, after]) => ({
						rewritten: true,
						paths:
							before.truncated || after.truncated
								? undefined
								: rangeDiffPaths(changes(before), changes(after)),
					})),
				)
			}),
			Effect.mapError(toVcsError),
		)
	}

	const fetchPullRequestHead: VcsProviderClient["fetchPullRequestHead"] = (installation, repo, number) =>
		client.getPullRequestHead(installation.externalInstallationId, repo.owner, repo.name, number).pipe(
			Effect.flatMap((pr) => {
				const headSha = decodeGitShaOption(pr.head.sha)
				const baseSha = decodeGitShaOption(pr.base.sha)
				return Option.isNone(headSha) || Option.isNone(baseSha)
					? Effect.fail(
							new GithubAppError({
								message: "Pull request carries a malformed commit sha",
							}),
						)
					: Effect.succeed<PullRequestHead>({
							number: pr.number,
							title: pr.title,
							url: pr.html_url,
							body: pr.body ?? null,
							authorLogin: pr.user?.login ?? null,
							state: pr.state,
							draft: pr.draft ?? false,
							headSha: headSha.value,
							headRef: pr.head.ref,
							baseSha: baseSha.value,
							baseRef: pr.base.ref,
							headRepoFullName: pr.head.repo?.full_name ?? null,
						})
			}),
			Effect.mapError(toVcsError),
		)

	const postPullRequestReply: VcsProviderClient["postPullRequestReply"] = (installation, repo, input) =>
		(input.threadRootId === undefined
			? client.createIssueComment(
					installation.externalInstallationId,
					repo.owner,
					repo.name,
					input.number,
					input.body,
				)
			: client.replyToReviewComment(
					installation.externalInstallationId,
					repo.owner,
					repo.name,
					input.number,
					input.threadRootId,
					input.body,
				)
		).pipe(
			Effect.mapBoth({
				onSuccess: (comment) => ({ url: comment.html_url }),
				onFailure: toVcsError,
			}),
		)

	const reactToComment: VcsProviderClient["reactToComment"] = (installation, repo, input) =>
		client
			.addCommentReaction(
				installation.externalInstallationId,
				repo.owner,
				repo.name,
				input.surface,
				input.commentId,
				input.content,
			)
			.pipe(Effect.mapError(toVcsError))

	const fetchCommenterPermission: VcsProviderClient["fetchCommenterPermission"] = (
		installation,
		repo,
		login,
	) =>
		client
			.getCollaboratorPermission(installation.externalInstallationId, repo.owner, repo.name, login)
			.pipe(Effect.mapError(toVcsError))

	const fetchPullRequestContext: VcsProviderClient["fetchPullRequestContext"] = (
		installation,
		repo,
		number,
	) =>
		client.getPullRequestContext(installation.externalInstallationId, repo.owner, repo.name, number).pipe(
			Effect.mapBoth({
				onSuccess: (raw): PullRequestContext => ({
					commits: Arr.map(raw.commits, (commit) => ({
						sha: commit.sha,
						message: commit.commit.message,
					})),
					comments: Arr.map(raw.comments, (comment) => ({
						author: comment.user?.login ?? "(deleted user)",
						path: comment.path ?? null,
						line: comment.line ?? null,
						body: comment.body ?? "",
					})),
					checks: Arr.map(raw.checks, (check) => ({
						name: check.name,
						status: check.status,
						conclusion: check.conclusion,
						title: check.output?.title ?? null,
					})),
				}),
				onFailure: toVcsError,
			}),
		)

	return {
		fetchPullRequests,
		fetchPullRequest,
		fetchPullRequestFiles,
		fetchPullRequestContext,
		fetchReviewThreads,
		resolveReviewThread,
		unresolveReviewThread,
		hideEarlierComments,
		fetchChangesSince,
		fetchPullRequestHead,
		postPullRequestReply,
		reactToComment,
		fetchCommenterPermission,
	}
}

import { Number as N, Array as Arr, Effect, Schema } from "effect"
import { GithubAppError } from "./github-app-errors"
import { PER_PAGE, collectPages } from "./github-pagination"
import { statusOf, isOk, failure, parseJson, repoBase, type GithubTransport } from "./github-app-transport"

/** GitHub lists at most 3,000 files for one pull request. */
const MAX_PR_FILE_PAGES = 30

export const GithubApiUser = Schema.Struct({
	login: Schema.String,
	avatar_url: Schema.optionalKey(Schema.String),
})

// A pull request as the REST API reports it, list and detail alike (the detail
// payload is a superset). `merged_at` — not `state` — is what distinguishes a
// merged PR from one closed unmerged; `state` alone only ever says open/closed.
const GithubApiPullRequestSchema = Schema.Struct({
	number: Schema.Number,
	title: Schema.String,
	html_url: Schema.String,
	state: Schema.String,
	draft: Schema.optionalKey(Schema.Boolean),
	updated_at: Schema.String,
	merged_at: Schema.NullOr(Schema.String),
	merge_commit_sha: Schema.NullOr(Schema.String),
	user: Schema.NullOr(GithubApiUser),
	head: Schema.Struct({ ref: Schema.String }),
	base: Schema.Struct({ ref: Schema.String }),
})
export type GithubApiPullRequest = typeof GithubApiPullRequestSchema.Type
const GithubApiPullRequestList = Schema.Array(GithubApiPullRequestSchema)

// One file of a pull request's diff. `patch` is absent for binary files and for
// files GitHub judges too large to inline; the caller reads those another way.
const GithubApiPullRequestFileSchema = Schema.Struct({
	filename: Schema.String,
	previous_filename: Schema.optionalKey(Schema.String),
	status: Schema.String,
	additions: Schema.Number,
	deletions: Schema.Number,
	patch: Schema.optionalKey(Schema.String),
})
const GithubApiPullRequestFileList = Schema.Array(GithubApiPullRequestFileSchema)

const GithubApiPullRequestCommitList = Schema.Array(
	Schema.Struct({ sha: Schema.String, commit: Schema.Struct({ message: Schema.String }) }),
)
const GithubApiDiscussionCommentList = Schema.Array(
	Schema.Struct({
		user: Schema.NullOr(GithubApiUser),
		body: Schema.optionalKey(Schema.NullOr(Schema.String)),
		path: Schema.optionalKey(Schema.String),
		line: Schema.optionalKey(Schema.NullOr(Schema.Number)),
		performed_via_github_app: Schema.optionalKey(Schema.NullOr(Schema.Struct({ id: Schema.Number }))),
	}),
)
const GithubApiCheckRunList = Schema.Struct({
	check_runs: Schema.Array(
		Schema.Struct({
			name: Schema.String,
			status: Schema.String,
			conclusion: Schema.NullOr(Schema.String),
			output: Schema.optionalKey(Schema.Struct({ title: Schema.NullOr(Schema.String) })),
			app: Schema.optionalKey(Schema.NullOr(Schema.Struct({ id: Schema.Number }))),
		}),
	),
})
const GithubApiPullRequestHead = Schema.Struct({
	number: Schema.Number,
	title: Schema.String,
	html_url: Schema.String,
	body: Schema.optionalKey(Schema.NullOr(Schema.String)),
	user: Schema.NullOr(GithubApiUser),
	state: Schema.String,
	draft: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
	head: Schema.Struct({
		sha: Schema.String,
		ref: Schema.String,
		repo: Schema.NullOr(Schema.Struct({ full_name: Schema.String })),
	}),
	base: Schema.Struct({
		sha: Schema.String,
		ref: Schema.String,
		/** The repository the pull request merges into; its default branch is what an approval is held to. */
		repo: Schema.optionalKey(
			Schema.NullOr(Schema.Struct({ default_branch: Schema.optionalKey(Schema.String) })),
		),
	}),
})
export type GithubApiPullRequestHead = typeof GithubApiPullRequestHead.Type
const GithubApiCollaboratorPermission = Schema.Struct({ permission: Schema.String })
export type GithubApiDiscussionComment = (typeof GithubApiDiscussionCommentList.Type)[number]

const decodePullRequestList = Schema.decodeUnknownEffect(GithubApiPullRequestList)
const decodePullRequest = Schema.decodeUnknownEffect(GithubApiPullRequestSchema)
const decodePullRequestFiles = Schema.decodeUnknownEffect(GithubApiPullRequestFileList)
const decodePullRequestCommits = Schema.decodeUnknownEffect(GithubApiPullRequestCommitList)
const decodeDiscussionComments = Schema.decodeUnknownEffect(GithubApiDiscussionCommentList)
const decodeCheckRunList = Schema.decodeUnknownEffect(GithubApiCheckRunList)
const decodePullRequestHead = Schema.decodeUnknownEffect(GithubApiPullRequestHead)
const decodeCollaboratorPermission = Schema.decodeUnknownEffect(GithubApiCollaboratorPermission)

export const makePullApi = ({ resolveConfig, mintInstallationToken, authedGet }: GithubTransport) => {
	// One page, newest-updated first — never a pagination walk. This feeds the
	// attach-a-PR picker, where the PR that fixes a live issue is recent by
	// construction, and a walk would spend an installation's rate budget on
	// history nobody is going to scroll to.
	//
	// Deliberately not `GET /search/issues`, which would allow server-side text
	// matching: its 30-req/min secondary limit is a poor fit for a keystroke-
	// driven picker. Filtering happens client-side over this page instead.
	const listPullRequests = Effect.fn("GithubAppClient.listPullRequests")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		limit: number,
		head?: string,
		state?: "open" | "all",
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const params = new URLSearchParams({
			...(head === undefined ? { state: "all" } : { state: state ?? "open", head }),
			sort: "updated",
			direction: "desc",
			per_page: String(N.min(limit, PER_PAGE)),
			page: "1",
		})
		const response = yield* authedGet(
			config,
			token,
			`${config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?${params.toString()}`,
		)
		if (!isOk(response)) return yield* failure(response, "List pull requests", "repository")
		const json = yield* parseJson(response, "List pull requests")
		return yield* decodePullRequestList(json).pipe(
			Effect.mapError(
				(cause) => new GithubAppError({ message: "Unexpected pull requests payload", cause }),
			),
		)
	})

	// `null` on 404 — a PR number that does not exist in this repo is an
	// expected answer (someone mistyped, or pasted a URL for another repo),
	// not a provider failure. Every other non-2xx stays repository-scoped.
	const getPullRequest = Effect.fn("GithubAppClient.getPullRequest")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		number: number,
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const response = yield* authedGet(
			config,
			token,
			`${config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}`,
		)
		if (statusOf(response) === 404) return null
		if (!isOk(response)) return yield* failure(response, "Get pull request", "repository")
		const json = yield* parseJson(response, "Get pull request")
		return yield* decodePullRequest(json).pipe(
			Effect.mapError(
				(cause) => new GithubAppError({ message: "Unexpected pull request payload", cause }),
			),
		)
	})

	// Every page: a review needs the whole diff, and GitHub itself stops at
	// 3,000 files, which is PER_PAGE * MAX_PR_FILE_PAGES. `truncated` says the listing hit that.
	const listPullRequestFiles = Effect.fn("GithubAppClient.listPullRequestFiles")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		number: number,
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const { items: files, truncated } = yield* collectPages(MAX_PR_FILE_PAGES, (page) =>
			Effect.gen(function* () {
				const response = yield* authedGet(
					config,
					token,
					`${config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}/files?per_page=${PER_PAGE}&page=${page}`,
				)
				if (!isOk(response)) return yield* failure(response, "List pull request files", "repository")
				const json = yield* parseJson(response, "List pull request files")
				return yield* decodePullRequestFiles(json).pipe(
					Effect.mapError(
						(cause) =>
							new GithubAppError({
								message: "Unexpected pull request files payload",
								cause,
							}),
					),
				)
			}),
		)
		return { files, truncated }
	})

	// One page of each: the reviewer wants the recent story, not the archive. Checks come
	// from the pull request's head. The App's own comments are left out, so the
	// reviewer is never told to avoid repeating itself by its own summary.
	const getPullRequestContext = Effect.fn("GithubAppClient.getPullRequestContext")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		number: number,
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const base = `${config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
		const getJson = Effect.fnUntraced(function* (url: string, context: string) {
			const response = yield* authedGet(config, token, url)
			if (!isOk(response)) return yield* failure(response, context, "repository")
			return yield* parseJson(response, context)
		})
		const unexpected = (what: string) => (cause: unknown) =>
			new GithubAppError({ message: `Unexpected ${what} payload`, cause })
		const pullRequestCommitsJson = yield* getJson(
			`${base}/pulls/${number}/commits?per_page=${PER_PAGE}`,
			"List pull request commits",
		)
		const commits = yield* decodePullRequestCommits(pullRequestCommitsJson).pipe(
			Effect.mapError(unexpected("pull request commits")),
		)
		const [inline, conversation] = yield* Effect.all(
			[
				getJson(
					`${base}/pulls/${number}/comments?per_page=${PER_PAGE}&sort=created&direction=desc`,
					"List review comments",
				),
				getJson(
					`${base}/issues/${number}/comments?per_page=${PER_PAGE}`,
					"List pull request comments",
				),
			],
			{ concurrency: 2 },
		)
		const notOwn = (comment: GithubApiDiscussionComment) =>
			String(comment.performed_via_github_app?.id ?? "") !== config.appId
		const allComments = [
			...(yield* decodeDiscussionComments(inline).pipe(Effect.mapError(unexpected("review comments")))),
			...(yield* decodeDiscussionComments(conversation).pipe(Effect.mapError(unexpected("comments")))),
		]
		const comments = Arr.filter(allComments, notOwn)
		// The commits list is oldest first and one page long; the head is the pull request's own.
		const pullRequestHeadJson = yield* getJson(`${base}/pulls/${number}`, "Get pull request")
		const head = (yield* decodePullRequestHead(pullRequestHeadJson).pipe(
			Effect.mapError(unexpected("pull request")),
		)).head.sha
		const checkRunListJson = yield* getJson(
			`${base}/commits/${head}/check-runs?per_page=${PER_PAGE}`,
			"List check runs",
		)
		const checks = Arr.filter(
			(yield* decodeCheckRunList(checkRunListJson).pipe(Effect.mapError(unexpected("check runs"))))
				.check_runs,
			(check) => String(check.app?.id ?? "") !== config.appId,
		)
		return { commits, comments, checks }
	})

	const getPullRequestHead = Effect.fn("GithubAppClient.getPullRequestHead")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		number: number,
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const response = yield* authedGet(config, token, `${repoBase(config, owner, repo)}/pulls/${number}`)
		if (!isOk(response)) return yield* failure(response, "Get pull request", "repository")
		const pullRequestHeadJson = yield* parseJson(response, "Get pull request")
		return yield* decodePullRequestHead(pullRequestHeadJson).pipe(
			Effect.mapError(
				(cause) => new GithubAppError({ message: "Unexpected pull request payload", cause }),
			),
		)
	})

	/** `admin`, `maintain`, `write`, `triage`, `read` or `none`. */
	const getCollaboratorPermission = Effect.fn("GithubAppClient.getCollaboratorPermission")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		login: string,
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const response = yield* authedGet(
			config,
			token,
			`${repoBase(config, owner, repo)}/collaborators/${encodeURIComponent(login)}/permission`,
		)
		// A 404 is a user who is not a collaborator at all.
		if (statusOf(response) === 404) return "none"
		if (!isOk(response)) return yield* failure(response, "Get collaborator permission", "repository")
		const collaboratorPermissionJson = yield* parseJson(response, "Get collaborator permission")
		const decoded = yield* decodeCollaboratorPermission(collaboratorPermissionJson).pipe(
			Effect.mapError(
				(cause) => new GithubAppError({ message: "Unexpected permission payload", cause }),
			),
		)
		return decoded.permission
	})

	return {
		listPullRequests,
		getPullRequest,
		listPullRequestFiles,
		getPullRequestContext,
		getPullRequestHead,
		getCollaboratorPermission,
	}
}

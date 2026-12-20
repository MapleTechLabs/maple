import { Array as Arr, Effect, Option, Schema } from "effect"
import { GithubAppError } from "./github-app-errors"
import { PER_PAGE, collectPages } from "./github-pagination"
import { statusOf, isOk, failure, parseJson, repoBase, type GithubTransport } from "./github-app-transport"
import { GithubApiUser } from "./github-pull-api"

const GithubApiCheckRunSchema = Schema.Struct({
	id: Schema.Number,
	status: Schema.String,
	html_url: Schema.NullOr(Schema.String),
})
const GithubApiOwnCheckRunList = Schema.Struct({ check_runs: Schema.Array(GithubApiCheckRunSchema) })

const GithubApiReviewSchema = Schema.Struct({
	id: Schema.Number,
	html_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

/** One review in a pull request's list: who left it and what it says now. */
const GithubApiListedReview = Schema.Struct({
	id: Schema.Number,
	state: Schema.String,
	user: Schema.NullOr(GithubApiUser),
	/** The head the review was given on; absent when its commit is gone from the repository. */
	commit_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
export type GithubApiListedReview = typeof GithubApiListedReview.Type
const GithubApiListedReviewList = Schema.Array(GithubApiListedReview)

/** GitHub accepts at most this many annotations per check-run request. */
export const CHECK_RUN_ANNOTATION_LIMIT = 50

export interface GithubCheckRunInput {
	readonly name: string
	readonly headSha: string
	/** `in_progress` while the review runs; the same run is then completed with its result. */
	readonly state:
		| { readonly status: "in_progress" }
		| { readonly status: "completed"; readonly conclusion: "success" | "neutral" | "failure" | "skipped" }
	readonly title: string
	readonly summary: string
	readonly annotations: ReadonlyArray<{
		readonly path: string
		readonly startLine: number
		readonly endLine: number
		readonly level: "notice" | "warning" | "failure"
		readonly title: string
		readonly message: string
	}>
	/** Leave an active (`in_progress`/`queued`) run untouched rather than overwriting it. */
	readonly skipIfInProgress?: boolean
}

export interface GithubReviewInput {
	readonly commitId: string
	readonly body: string
	readonly comments: ReadonlyArray<{
		readonly path: string
		readonly line: number
		readonly startLine?: number
		readonly body: string
	}>
	/**
	 * `COMMENT` (the default) never approves or blocks a merge. `APPROVE` is only for a repository
	 * that turned on `autoApprove` and a pull request the review found safe to merge unread.
	 */
	readonly event?: "COMMENT" | "APPROVE"
}

/** Every pull request has few reviews; ten pages is far past what one gets. */
const MAX_REVIEW_PAGES = 10

const decodeCheckRun = Schema.decodeUnknownEffect(GithubApiCheckRunSchema)
const decodeOwnCheckRunList = Schema.decodeUnknownEffect(GithubApiOwnCheckRunList)
const decodeReview = Schema.decodeUnknownEffect(GithubApiReviewSchema)
const decodeListedReviewList = Schema.decodeUnknownEffect(GithubApiListedReviewList)

export const makeReviewApi = ({
	resolveConfig,
	mintInstallationToken,
	authedGet,
	authedSend,
}: GithubTransport) => {
	// Needs `checks: write` on the App. A 403 here is the installation not
	// having accepted that permission yet; the provider maps it to a
	// repository-scoped failure the review records as `publish_error`.
	// The App's latest run of this name on the head is updated in place rather than
	// duplicated, so a review shows as running in CI, completes in place, and updates
	// its conclusion/annotations when a later reply settles findings.
	const upsertCheckRun = Effect.fn("GithubAppClient.upsertCheckRun")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		input: GithubCheckRunInput,
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const base = `${config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
		const listed = yield* authedGet(
			config,
			token,
			`${base}/commits/${encodeURIComponent(input.headSha)}/check-runs?check_name=${encodeURIComponent(input.name)}&app_id=${encodeURIComponent(config.appId)}&filter=latest`,
		)
		if (!isOk(listed)) return yield* failure(listed, "List check runs", "repository")
		const ownCheckRunListJson = yield* parseJson(listed, "List check runs")
		const ownCheckRunList = yield* decodeOwnCheckRunList(ownCheckRunListJson).pipe(
			Effect.mapError(
				(cause) => new GithubAppError({ message: "Unexpected check run list payload", cause }),
			),
		)
		const inProgress = Option.getOrUndefined(
			Arr.findFirst(ownCheckRunList.check_runs, (run) => run.status !== "completed"),
		)
		if (input.skipIfInProgress === true && inProgress !== undefined) {
			yield* Effect.annotateCurrentSpan({
				"vcs.check_run.status": input.state.status,
				"vcs.check_run.updated": false,
				"vcs.check_run.skipped": "in_progress",
			})
			return { id: inProgress.id, html_url: null }
		}
		const existing = inProgress ?? ownCheckRunList.check_runs[0]
		yield* Effect.annotateCurrentSpan({
			"vcs.check_run.status": input.state.status,
			"vcs.check_run.updated": existing !== undefined,
		})
		const output = {
			title: input.title,
			summary: input.summary,
			annotations: Arr.map(input.annotations.slice(0, CHECK_RUN_ANNOTATION_LIMIT), (annotation) => ({
				path: annotation.path,
				start_line: annotation.startLine,
				end_line: annotation.endLine,
				annotation_level: annotation.level,
				title: annotation.title,
				message: annotation.message,
			})),
		}
		const state =
			input.state.status === "completed"
				? { status: "completed", conclusion: input.state.conclusion }
				: { status: "in_progress" }
		const response =
			existing === undefined
				? yield* authedSend(
						"POST",
						token,
						`${base}/check-runs`,
						{ name: input.name, head_sha: input.headSha, ...state, output },
						"Create check run",
					)
				: yield* authedSend(
						"PATCH",
						token,
						`${base}/check-runs/${existing.id}`,
						{ ...state, output },
						"Update check run",
					)
		if (!isOk(response)) return yield* failure(response, "Write check run", "repository")
		const json = yield* parseJson(response, "Write check run")
		return yield* decodeCheckRun(json).pipe(
			Effect.mapError(
				(cause) => new GithubAppError({ message: "Unexpected check run payload", cause }),
			),
		)
	})

	// Needs `pull_requests: write`. `event` is `COMMENT` unless the caller asks to approve
	// (see GithubReviewInput); a review never requests changes. Every comment is on the new
	// side of the diff, which is the only side a line-anchored comment can name.
	const createPullRequestReview = Effect.fn("GithubAppClient.createPullRequestReview")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		number: number,
		input: GithubReviewInput,
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const response = yield* authedSend(
			"POST",
			token,
			`${config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}/reviews`,
			{
				commit_id: input.commitId,
				body: input.body,
				event: input.event ?? "COMMENT",
				comments: Arr.map(input.comments, (comment) => ({
					path: comment.path,
					line: comment.line,
					side: "RIGHT",
					...Option.match(Option.fromUndefinedOr(comment.startLine), {
						onNone: () => undefined,
						onSome: (startLine) => ({ start_line: startLine, start_side: "RIGHT" }),
					}),
					body: comment.body,
				})),
			},
			"Create pull request review",
		)
		// 422 is GitHub declining this review (a line outside the diff): an answer, so none.
		if (statusOf(response) === 422) {
			yield* Effect.annotateCurrentSpan("vcs.pull_request.review_refused", true)
			return Option.none<typeof GithubApiReviewSchema.Type>()
		}
		if (!isOk(response)) return yield* failure(response, "Create pull request review", "repository")
		const json = yield* parseJson(response, "Create pull request review")
		return yield* decodeReview(json).pipe(
			Effect.mapBoth({
				onSuccess: Option.some,
				onFailure: (cause) => new GithubAppError({ message: "Unexpected review payload", cause }),
			}),
		)
	})

	/** Every review on the pull request, oldest first. Needs `pull_requests: read`. */
	const listPullRequestReviews = Effect.fn("GithubAppClient.listPullRequestReviews")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		number: number,
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		// GitHub lists oldest first, so a truncated list misses the newest reviews.
		return yield* collectPages(MAX_REVIEW_PAGES, (page) =>
			Effect.gen(function* () {
				const response = yield* authedGet(
					config,
					token,
					`${repoBase(config, owner, repo)}/pulls/${number}/reviews?per_page=${PER_PAGE}&page=${page}`,
				)
				if (!isOk(response)) return yield* failure(response, "List reviews", "repository")
				const json = yield* parseJson(response, "List reviews")
				return yield* decodeListedReviewList(json).pipe(
					Effect.mapError(
						(cause) => new GithubAppError({ message: "Unexpected reviews payload", cause }),
					),
				)
			}),
		)
	})

	/**
	 * Dismiss a review, so an approval no longer counts toward a merge. Needs
	 * `pull_requests: write`; an App can always dismiss its own review.
	 */
	const dismissPullRequestReview = Effect.fn("GithubAppClient.dismissPullRequestReview")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		number: number,
		reviewId: number,
		message: string,
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const response = yield* authedSend(
			"PUT",
			token,
			`${repoBase(config, owner, repo)}/pulls/${number}/reviews/${reviewId}/dismissals`,
			{ message, event: "DISMISS" },
			"Dismiss review",
		)
		if (!isOk(response)) return yield* failure(response, "Dismiss review", "repository")
	})

	/**
	 * Create or edit the one comment carrying `marker`, so a later write with the same marker
	 * updates the same comment. Only a comment this App wrote is edited: a person who
	 * quoted the marker keeps their comment, and the App could not edit it anyway.
	 */

	return {
		upsertCheckRun,
		createPullRequestReview,
		listPullRequestReviews,
		dismissPullRequestReview,
	}
}

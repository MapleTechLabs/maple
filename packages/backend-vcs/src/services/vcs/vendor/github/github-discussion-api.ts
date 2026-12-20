import { Number as N, Array as Arr, Effect, Option, Schema, Stream, String as Str } from "effect"
import { GithubAppError } from "./github-app-errors"
import { PER_PAGE } from "./github-pagination"
import { statusOf, isOk, failure, parseJson, repoBase, type GithubTransport } from "./github-app-transport"

const GithubApiCreatedComment = Schema.Struct({ id: Schema.Number, html_url: Schema.String })
const GithubApiReviewCommentList = Schema.Array(
	Schema.Struct({
		id: Schema.Number,
		path: Schema.String,
		line: Schema.optionalKey(Schema.NullOr(Schema.Number)),
		original_line: Schema.optionalKey(Schema.NullOr(Schema.Number)),
	}),
)

const GithubGraphqlErrors = Schema.optionalKey(
	Schema.NullOr(Schema.Array(Schema.Struct({ message: Schema.String }))),
)
const GithubReviewThreadsResponse = Schema.Struct({
	data: Schema.optionalKey(
		Schema.NullOr(
			Schema.Struct({
				repository: Schema.NullOr(
					Schema.Struct({
						pullRequest: Schema.NullOr(
							Schema.Struct({
								reviewThreads: Schema.Struct({
									nodes: Schema.Array(
										Schema.Struct({
											id: Schema.String,
											isResolved: Schema.Boolean,
											resolvedBy: Schema.optionalKey(
												Schema.NullOr(Schema.Struct({ login: Schema.String })),
											),
											comments: Schema.Struct({
												totalCount: Schema.optionalKey(Schema.Number),
												nodes: Schema.Array(
													Schema.Struct({
														databaseId: Schema.NullOr(Schema.Number),
														author: Schema.NullOr(
															Schema.Struct({
																login: Schema.String,
																__typename: Schema.optionalKey(Schema.String),
															}),
														),
														body: Schema.String,
														reactionGroups: Schema.optionalKey(
															Schema.NullOr(
																Schema.Array(
																	Schema.Struct({
																		content: Schema.String,
																		reactors: Schema.Struct({
																			totalCount: Schema.Number,
																		}),
																	}),
																),
															),
														),
													}),
												),
											}),
										}),
									),
								}),
							}),
						),
					}),
				),
			}),
		),
	),
	errors: GithubGraphqlErrors,
})
const GithubMutationResponse = Schema.Struct({ errors: GithubGraphqlErrors })

const GithubApiIssueCommentSchema = Schema.Struct({
	id: Schema.Number,
	node_id: Schema.optionalKey(Schema.String),
	html_url: Schema.String,
	body: Schema.optionalKey(Schema.NullOr(Schema.String)),
	performed_via_github_app: Schema.optionalKey(Schema.NullOr(Schema.Struct({ id: Schema.Number }))),
})
const GithubApiIssueCommentList = Schema.Array(GithubApiIssueCommentSchema)

/** Pages of issue comments searched for the review's own summary comment before posting a new one. */
const MAX_COMMENT_PAGES = 10

const decodeReviewCommentList = Schema.decodeUnknownEffect(GithubApiReviewCommentList)
const decodeCreatedComment = Schema.decodeUnknownEffect(GithubApiCreatedComment)
const decodeReviewThreads = Schema.decodeUnknownEffect(GithubReviewThreadsResponse)
const decodeMutation = Schema.decodeUnknownEffect(GithubMutationResponse)

const REVIEW_THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes {
          id isResolved resolvedBy { login }
          comments(first: 20) {
            totalCount
            nodes { databaseId author { login __typename } body reactionGroups { content reactors { totalCount } } }
          }
        }
      }
    }
  }
}`
const RESOLVE_THREAD_MUTATION = `mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) { thread { id } }
}`
const UNRESOLVE_THREAD_MUTATION = `mutation($threadId: ID!) {
  unresolveReviewThread(input: { threadId: $threadId }) { thread { id } }
}`

const COMMENT_STATES_QUERY = `query($ids: [ID!]!) {
  nodes(ids: $ids) { ... on IssueComment { id isMinimized } }
}`
const MINIMIZE_COMMENT_MUTATION = `mutation($id: ID!) {
  minimizeComment(input: { subjectId: $id, classifier: OUTDATED }) { minimizedComment { isMinimized } }
}`
const GithubCommentStatesResponse = Schema.Struct({
	data: Schema.optionalKey(
		Schema.NullOr(
			Schema.Struct({
				nodes: Schema.Array(
					Schema.NullOr(
						Schema.Struct({
							id: Schema.optionalKey(Schema.String),
							isMinimized: Schema.optionalKey(Schema.Boolean),
						}),
					),
				),
			}),
		),
	),
	errors: GithubGraphqlErrors,
})
const decodeCommentStates = Schema.decodeUnknownEffect(GithubCommentStatesResponse)

/** GitHub.com serves GraphQL at `/graphql`; Enterprise at `/api/graphql` beside `/api/v3`. */
const graphqlUrl = (apiBaseUrl: string) =>
	Str.endsWith("/api/v3")(apiBaseUrl)
		? `${Str.slice(0, -"/v3".length)(apiBaseUrl)}/graphql`
		: `${apiBaseUrl}/graphql`
const decodeIssueComment = Schema.decodeUnknownEffect(GithubApiIssueCommentSchema)
const decodeIssueCommentList = Schema.decodeUnknownEffect(GithubApiIssueCommentList)

export const makeDiscussionApi = ({
	resolveConfig,
	mintInstallationToken,
	authedGet,
	authedSend,
	sendJson,
}: GithubTransport) => {
	const graphql = Effect.fnUntraced(function* (
		externalInstallationId: string,
		query: string,
		variables: Record<string, unknown>,
		context: string,
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const response = yield* authedSend(
			"POST",
			token,
			graphqlUrl(config.apiBaseUrl),
			{ query, variables },
			context,
			// A query reads only, so a passing 5xx may send it again; a mutation is sent once.
			Str.startsWith("query")(Str.trim(query)),
		)
		if (!isOk(response)) return yield* failure(response, context, "repository")
		return yield* parseJson(response, context)
	})

	const graphqlFailure = (context: string, errors: ReadonlyArray<{ readonly message: string }>) =>
		new GithubAppError({
			message: `${context} failed: ${Str.slice(
				0,
				300,
			)(
				Arr.join(
					Arr.map(errors, (error) => error.message),
					"; ",
				),
			)}`,
			scope: "repository",
		})

	/** Every review thread of a pull request, with the first comments of each. */
	const listReviewThreads = Effect.fn("GithubAppClient.listReviewThreads")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		number: number,
	) {
		const json = yield* graphql(
			externalInstallationId,
			REVIEW_THREADS_QUERY,
			{ owner, name: repo, number },
			"List review threads",
		)
		const decoded = yield* decodeReviewThreads(json).pipe(
			Effect.mapError(
				(cause) => new GithubAppError({ message: "Unexpected review threads payload", cause }),
			),
		)
		if (decoded.errors && decoded.errors.length > 0)
			return yield* graphqlFailure("List review threads", decoded.errors)
		return decoded.data?.repository?.pullRequest?.reviewThreads.nodes ?? []
	})

	// Needs `pull_requests: write`, which posting the review already required.
	const resolveReviewThread = Effect.fn("GithubAppClient.resolveReviewThread")(function* (
		externalInstallationId: string,
		threadId: string,
	) {
		const json = yield* graphql(
			externalInstallationId,
			RESOLVE_THREAD_MUTATION,
			{ threadId },
			"Resolve review thread",
		)
		const decoded = yield* decodeMutation(json).pipe(
			Effect.mapError((cause) => new GithubAppError({ message: "Unexpected mutation payload", cause })),
		)
		if (decoded.errors && decoded.errors.length > 0)
			return yield* graphqlFailure("Resolve review thread", decoded.errors)
	})

	// Needs `pull_requests: write`, like resolving the thread.
	const unresolveReviewThread = Effect.fn("GithubAppClient.unresolveReviewThread")(function* (
		externalInstallationId: string,
		threadId: string,
	) {
		const json = yield* graphql(
			externalInstallationId,
			UNRESOLVE_THREAD_MUTATION,
			{ threadId },
			"Unresolve review thread",
		)
		const decoded = yield* decodeMutation(json).pipe(
			Effect.mapError((cause) => new GithubAppError({ message: "Unexpected mutation payload", cause })),
		)
		if (decoded.errors && decoded.errors.length > 0)
			return yield* graphqlFailure("Unresolve review thread", decoded.errors)
	})

	/**
	 * Hide this App's earlier comments that start with `prefix` as outdated, all but the one
	 * carrying `keep` and any posted after it. Already hidden ones are skipped, so a push costs
	 * one call per newly outdated comment. Answers how many it hid.
	 */
	const minimizeEarlierComments = Effect.fn("GithubAppClient.minimizeEarlierComments")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		number: number,
		prefix: string,
		keep: string,
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const base = `${config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
		const matching = yield* Stream.paginate(1, (page: number) =>
			Effect.gen(function* () {
				const response = yield* authedGet(
					config,
					token,
					`${base}/issues/${number}/comments?per_page=${PER_PAGE}&page=${page}`,
				)
				if (!isOk(response))
					return yield* failure(response, "List pull request comments", "repository")
				const issueCommentListJson = yield* parseJson(response, "List pull request comments")
				const comments = yield* decodeIssueCommentList(issueCommentListJson).pipe(
					Effect.mapError(
						(cause) => new GithubAppError({ message: "Unexpected comments payload", cause }),
					),
				)
				const more = comments.length >= PER_PAGE && page < MAX_COMMENT_PAGES
				return [comments, more ? Option.some(N.increment(page)) : Option.none<number>()] as const
			}),
		).pipe(
			Stream.filter(
				(comment) =>
					String(comment.performed_via_github_app?.id ?? "") === config.appId &&
					Str.startsWith(prefix)(comment.body ?? ""),
			),
			Stream.runCollect,
		)
		// Only comments posted before the kept one: a newer review's comment stays shown.
		const kept = Arr.filter(matching, (comment) => Str.includes(keep)(comment.body ?? ""))
		const keptId =
			kept.length === 0
				? Infinity
				: Arr.reduce(kept, Number.NEGATIVE_INFINITY, (max, comment) => N.max(max, comment.id))
		const earlier = Arr.filter(
			matching,
			(comment) => comment.id < keptId && !Str.includes(keep)(comment.body ?? ""),
		)
		const ids = Arr.flatMap(earlier, (comment) =>
			comment.node_id === undefined ? [] : [comment.node_id],
		)
		if (ids.length === 0) return 0
		// `nodes(ids:)` takes at most 100 ids a query.
		const shown = yield* Effect.forEach(Arr.chunksOf(ids, 100), (chunk) =>
			Effect.gen(function* () {
				const commentStatesJson = yield* graphql(
					externalInstallationId,
					COMMENT_STATES_QUERY,
					{ ids: chunk },
					"Read comment states",
				)
				const states = yield* decodeCommentStates(commentStatesJson).pipe(
					Effect.mapError(
						(cause) =>
							new GithubAppError({
								message: "Unexpected comment states payload",
								cause,
							}),
					),
				)
				if (states.errors && states.errors.length > 0)
					return yield* graphqlFailure("Read comment states", states.errors)
				return Arr.flatMap(states.data?.nodes ?? [], (node) =>
					node?.id !== undefined && node.isMinimized === false ? [node.id] : [],
				)
			}),
		).pipe(Effect.map((pages) => pages.flat()))
		yield* Effect.forEach(
			shown,
			(id) =>
				Effect.gen(function* () {
					const mutationJson = yield* graphql(
						externalInstallationId,
						MINIMIZE_COMMENT_MUTATION,
						{ id },
						"Minimize comment",
					)
					const decoded = yield* decodeMutation(mutationJson).pipe(
						Effect.mapError(
							(cause) => new GithubAppError({ message: "Unexpected mutation payload", cause }),
						),
					)
					if (decoded.errors && decoded.errors.length > 0)
						return yield* graphqlFailure("Minimize comment", decoded.errors)
				}),
			{ discard: true },
		)
		return shown.length
	})

	/** The inline comments one review created, for their ids. */
	const listReviewComments = Effect.fn("GithubAppClient.listReviewComments")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		number: number,
		reviewId: number,
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const response = yield* authedGet(
			config,
			token,
			`${config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}/reviews/${reviewId}/comments?per_page=${PER_PAGE}`,
		)
		if (!isOk(response)) return yield* failure(response, "List review comments", "repository")
		const reviewCommentListJson = yield* parseJson(response, "List review comments")
		return yield* decodeReviewCommentList(reviewCommentListJson).pipe(
			Effect.mapError(
				(cause) => new GithubAppError({ message: "Unexpected review comments payload", cause }),
			),
		)
	})

	const replyToReviewComment = Effect.fn("GithubAppClient.replyToReviewComment")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		number: number,
		commentId: string,
		body: string,
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const response = yield* authedSend(
			"POST",
			token,
			`${config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}/comments/${encodeURIComponent(commentId)}/replies`,
			{ body },
			"Reply to review comment",
		)
		if (!isOk(response)) return yield* failure(response, "Reply to review comment", "repository")
		const createdCommentJson = yield* parseJson(response, "Reply to review comment")
		return yield* decodeCreatedComment(createdCommentJson).pipe(
			Effect.mapError((cause) => new GithubAppError({ message: "Unexpected reply payload", cause })),
		)
	})

	const createIssueComment = Effect.fn("GithubAppClient.createIssueComment")(
		(externalInstallationId: string, owner: string, repo: string, number: number, body: string) =>
			sendJson(
				externalInstallationId,
				"POST",
				(config) => `${repoBase(config, owner, repo)}/issues/${number}/comments`,
				{ body },
				"Create comment",
				GithubApiCreatedComment,
			),
	)

	/** A reaction on a comment; `review_thread` comments live under pulls, the rest under issues. */
	const addCommentReaction = Effect.fn("GithubAppClient.addCommentReaction")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		surface: "conversation" | "review_thread",
		commentId: string,
		content: "eyes" | "+1" | "confused",
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const kind = surface === "review_thread" ? "pulls" : "issues"
		const response = yield* authedSend(
			"POST",
			token,
			`${repoBase(config, owner, repo)}/${kind}/comments/${encodeURIComponent(commentId)}/reactions`,
			{ content },
			"Add reaction",
		)
		if (!isOk(response)) return yield* failure(response, "Add reaction", "repository")
	})

	const upsertIssueComment = Effect.fn("GithubAppClient.upsertIssueComment")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		number: number,
		marker: string,
		// A function writes from the comment already there, so a status line keeps what it sits on;
		// `undefined` from it leaves the comment alone (the result is whatever is there), `null` deletes it.
		body: string | ((existing: string | undefined) => string | null | undefined),
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const base = `${config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
		// Read lazily: paging stops at the first page holding the marked comment.
		const found = yield* Stream.paginate(1, (page: number) =>
			Effect.gen(function* () {
				const response = yield* authedGet(
					config,
					token,
					`${base}/issues/${number}/comments?per_page=${PER_PAGE}&page=${page}`,
				)
				if (!isOk(response))
					return yield* failure(response, "List pull request comments", "repository")
				const issueCommentListJson = yield* parseJson(response, "List pull request comments")
				const comments = yield* decodeIssueCommentList(issueCommentListJson).pipe(
					Effect.mapError(
						(cause) => new GithubAppError({ message: "Unexpected comments payload", cause }),
					),
				)
				const match = Option.getOrUndefined(
					Arr.findFirst(
						comments,
						(comment) =>
							Str.includes(marker)(comment.body ?? "") &&
							String(comment.performed_via_github_app?.id ?? "") === config.appId,
					),
				)
				const more = match === undefined && comments.length >= PER_PAGE && page < MAX_COMMENT_PAGES
				return [
					match === undefined ? [] : [match],
					more ? Option.some(N.increment(page)) : Option.none<number>(),
				] as const
			}),
		).pipe(Stream.runHead)
		const existing = Option.getOrUndefined(found)
		yield* Effect.annotateCurrentSpan("vcs.pull_request.comment_updated", existing !== undefined)
		const text = typeof body === "string" ? body : body(existing?.body ?? undefined)
		if (text === undefined) return existing
		if (text === null) {
			if (existing === undefined) return undefined
			const deleted = yield* authedSend(
				"DELETE",
				token,
				`${base}/issues/comments/${existing.id}`,
				undefined,
				"Delete comment",
			)
			// Already gone is what was asked for.
			if (!isOk(deleted) && statusOf(deleted) !== 404)
				return yield* failure(deleted, "Delete pull request comment", "repository")
			return undefined
		}
		const response =
			existing === undefined
				? yield* authedSend(
						"POST",
						token,
						`${base}/issues/${number}/comments`,
						{ body: text },
						"Create comment",
					)
				: yield* authedSend(
						"PATCH",
						token,
						`${base}/issues/comments/${existing.id}`,
						{ body: text },
						"Update comment",
					)
		if (!isOk(response)) return yield* failure(response, "Write pull request comment", "repository")
		const issueCommentJson = yield* parseJson(response, "Write pull request comment")
		return yield* decodeIssueComment(issueCommentJson).pipe(
			Effect.mapError((cause) => new GithubAppError({ message: "Unexpected comment payload", cause })),
		)
	})

	return {
		listReviewThreads,
		resolveReviewThread,
		unresolveReviewThread,
		minimizeEarlierComments,
		listReviewComments,
		replyToReviewComment,
		createIssueComment,
		addCommentReaction,
		upsertIssueComment,
	}
}

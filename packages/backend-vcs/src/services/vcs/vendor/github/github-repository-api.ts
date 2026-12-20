import { GitCommitSha } from "@maple/domain/http"
import { Number as N, Effect, Option, Schema, String as Str } from "effect"
import { GithubAppError, type RepositoryListingError, toRepositoryListingError } from "./github-app-errors"
import { PER_PAGE, MAX_PAGES, collectPages } from "./github-pagination"
import { statusOf, isOk, failure, parseJson, repoBase, type GithubTransport } from "./github-app-transport"

// Pages walked per consumer invocation before yielding a continuation. Caps
// wall-clock per invocation to stay under Cloudflare Queues' 15-min limit;
// the remainder resumes from a committer-date watermark in a follow-up job.
export const COMMIT_PAGES_PER_INVOCATION = 25

const GithubApiRepoSchema = Schema.Struct({
	id: Schema.Number,
	name: Schema.String,
	full_name: Schema.String,
	private: Schema.Boolean,
	archived: Schema.optionalKey(Schema.Boolean),
	default_branch: Schema.optionalKey(Schema.String),
	html_url: Schema.String,
	owner: Schema.Struct({ login: Schema.String }),
})

const GithubInstallationReposResponse = Schema.Struct({
	total_count: Schema.Number,
	repositories: Schema.Array(GithubApiRepoSchema),
})

const GithubApiCommitAuthor = Schema.Struct({
	name: Schema.optionalKey(Schema.NullOr(Schema.String)),
	email: Schema.optionalKey(Schema.NullOr(Schema.String)),
	date: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

// A commit's `author` is a user, null, or `{}` when its email maps to no account.
const GithubApiCommitUser = Schema.Struct({
	login: Schema.optionalKey(Schema.String),
	avatar_url: Schema.optionalKey(Schema.String),
})

const GithubApiCommitSchema = Schema.Struct({
	sha: GitCommitSha,
	html_url: Schema.String,
	commit: Schema.Struct({
		message: Schema.String,
		author: Schema.NullOr(GithubApiCommitAuthor),
		committer: Schema.optionalKey(Schema.NullOr(GithubApiCommitAuthor)),
	}),
	author: Schema.NullOr(GithubApiCommitUser),
})
export type GithubApiCommit = typeof GithubApiCommitSchema.Type

/** A commit walk: complete, or cut short with the commits fetched so far. */
type CommitWalk =
	| { readonly commits: ReadonlyArray<GithubApiCommit>; readonly complete: true }
	| {
			readonly commits: ReadonlyArray<GithubApiCommit>
			readonly complete: false
			readonly reason: "page-budget"
	  }
	| {
			readonly commits: ReadonlyArray<GithubApiCommit>
			readonly complete: false
			readonly reason: "rate-limited"
			readonly retryAfterSeconds: number
	  }

const GithubApiCommitList = Schema.Array(GithubApiCommitSchema)

const GithubApiBranchSchema = Schema.Struct({
	name: Schema.String,
	commit: Schema.Struct({ sha: GitCommitSha }),
})
const GithubApiBranchList = Schema.Array(GithubApiBranchSchema)

/** A push or merge a repository's rulesets evaluated (`GET /repos/{o}/{r}/rulesets/rule-suites`). */
const GithubApiRuleSuiteSchema = Schema.Struct({
	id: Schema.Number,
	actor_id: Schema.optionalKey(Schema.NullOr(Schema.Number)),
	actor_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
	before_sha: Schema.optionalKey(Schema.String),
	after_sha: Schema.optionalKey(Schema.String),
	ref: Schema.String,
	pushed_at: Schema.String,
	result: Schema.String,
})
export type GithubApiRuleSuite = typeof GithubApiRuleSuiteSchema.Type
const GithubApiRuleSuiteList = Schema.Array(GithubApiRuleSuiteSchema)

/** Which rules of one rule suite passed or failed. */
const GithubApiRuleSuiteDetailSchema = Schema.Struct({
	rule_evaluations: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				rule_type: Schema.String,
				result: Schema.String,
				enforcement: Schema.optionalKey(Schema.String),
			}),
		),
	),
})
export type GithubApiRuleSuiteDetail = typeof GithubApiRuleSuiteDetailSchema.Type

const decodeRepositorySize = Schema.decodeUnknownEffect(Schema.Struct({ size: Schema.Number }))
const decodeInstallationRepos = Schema.decodeUnknownEffect(GithubInstallationReposResponse)
const decodeCommitList = Schema.decodeUnknownEffect(GithubApiCommitList)
const decodeCommit = Schema.decodeUnknownEffect(GithubApiCommitSchema)
const decodeBranchList = Schema.decodeUnknownEffect(GithubApiBranchList)
const decodeRuleSuiteList = Schema.decodeUnknownEffect(GithubApiRuleSuiteList)
const decodeRuleSuiteDetail = Schema.decodeUnknownEffect(GithubApiRuleSuiteDetailSchema)

export const makeRepositoryApi = ({ resolveConfig, mintInstallationToken, authedGet }: GithubTransport) => {
	const listInstallationRepositories = Effect.fn("GithubAppClient.listInstallationRepositories")(function* (
		externalInstallationId: string,
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const { items: repos, truncated } = yield* collectPages(MAX_PAGES, (page) =>
			Effect.gen(function* () {
				const response = yield* authedGet(
					config,
					token,
					`${config.apiBaseUrl}/installation/repositories?per_page=${PER_PAGE}&page=${page}`,
				)
				if (!isOk(response)) return yield* failure(response, "List installation repositories")
				const json = yield* parseJson(response, "List installation repositories")
				const decoded = yield* decodeInstallationRepos(json).pipe(
					Effect.mapError(
						(cause) =>
							new GithubAppError({
								message: "Unexpected installation repositories payload",
								cause,
							}),
					),
				)
				return decoded.repositories
			}),
		)
		// Exhausted the page cap without a short final page → likely truncated.
		if (truncated) {
			yield* Effect.logWarning("[GitHub] Installation repositories truncated at page cap").pipe(
				Effect.annotateLogs({
					externalInstallationId,
					maxPages: MAX_PAGES,
					fetched: repos.length,
				}),
			)
		}
		return repos
	})

	// Returns `truncated` when the page cap is hit so the caller can skip
	// delete-reconciliation. Scoped to "repository" so a 404 means "repo
	// unavailable", not "no branches".
	const listBranches = Effect.fn("GithubAppClient.listBranches")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const base = `${config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches`
		const { items: branches, truncated } = yield* collectPages(MAX_PAGES, (page) =>
			Effect.gen(function* () {
				const response = yield* authedGet(config, token, `${base}?per_page=${PER_PAGE}&page=${page}`)
				if (!isOk(response))
					return yield* failure(response, "List branches", "repository").pipe(
						Effect.mapError(toRepositoryListingError),
					)
				const json = yield* parseJson(response, "List branches")
				return yield* decodeBranchList(json).pipe(
					Effect.mapError(
						(cause) => new GithubAppError({ message: "Unexpected branches payload", cause }),
					),
				)
			}),
		)
		if (truncated) {
			yield* Effect.logWarning("[GitHub] Branches truncated at page cap").pipe(
				Effect.annotateLogs({ owner, repo, maxPages: MAX_PAGES, fetched: branches.length }),
			)
		}
		return { branches, truncated }
	})

	// Returns commits page-by-page until the window is exhausted OR the
	// per-invocation page budget is hit. Two ways a walk is cut short, both
	// reported as a *partial* result (commits kept, never refetched) so the
	// caller can checkpoint + requeue:
	//  - `"rate-limited"`: a rate limit too far out to ride inline (from the
	//    token mint OR any page), caught at the outer level.
	//  - `"page-budget"`: `COMMIT_PAGES_PER_INVOCATION` full pages fetched with
	//    more to come — yield so one invocation stays under the queue's limit.
	const listCommits = Effect.fn("GithubAppClient.listCommits")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		params: { sha?: string; sinceIso?: string; untilIso?: string },
	) {
		const rateLimited = (error: RepositoryListingError, commits: ReadonlyArray<GithubApiCommit>) =>
			!Schema.is(GithubAppError)(error) || error.retryAfterSeconds === undefined
				? Effect.fail(error)
				: Effect.succeed({
						commits,
						complete: false as const,
						reason: "rate-limited" as const,
						retryAfterSeconds: error.retryAfterSeconds,
					})
		return yield* Effect.gen(function* () {
			const config = yield* resolveConfig
			const token = yield* mintInstallationToken(externalInstallationId)
			const base = `${config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits`
			const fetchPage = Effect.fnUntraced(function* (page: number) {
				const query = new URLSearchParams({ per_page: String(PER_PAGE), page: String(page) })
				if (params.sha) query.set("sha", params.sha)
				if (params.sinceIso) query.set("since", params.sinceIso)
				if (params.untilIso) query.set("until", params.untilIso)
				const response = yield* authedGet(config, token, `${base}?${query.toString()}`)
				// 409 = empty repository → genuinely no commits, not an error.
				if (statusOf(response) === 409) return undefined
				// Anything else non-2xx (incl. 404 = repo deleted / access lost) is
				// surfaced as a repository-scoped failure so the orchestrator can mark
				// the repo unavailable rather than mistaking it for an empty repo.
				if (!isOk(response))
					return yield* failure(response, "List commits", "repository").pipe(
						Effect.mapError(toRepositoryListingError),
					)
				const json = yield* parseJson(response, "List commits")
				return yield* decodeCommitList(json).pipe(
					Effect.mapError(
						(cause) => new GithubAppError({ message: "Unexpected commits payload", cause }),
					),
				)
			})
			// Commits fetched before a rate limit are kept in the partial result.
			const walk = (
				page: number,
				commits: ReadonlyArray<GithubApiCommit>,
			): Effect.Effect<CommitWalk, RepositoryListingError> =>
				page > COMMIT_PAGES_PER_INVOCATION
					? // Full final page with no break → more remain; yield a continuation.
						Effect.succeed({
							commits,
							complete: false as const,
							reason: "page-budget" as const,
						})
					: fetchPage(page).pipe(
							Effect.matchEffect({
								onFailure: (error) => rateLimited(error, commits),
								onSuccess: (decoded): Effect.Effect<CommitWalk, RepositoryListingError> => {
									if (decoded === undefined)
										return Effect.succeed({ commits, complete: true as const })
									const next = [...commits, ...decoded]
									return decoded.length < PER_PAGE
										? Effect.succeed({ commits: next, complete: true as const })
										: walk(N.increment(page), next)
								},
							}),
						)
			return yield* walk(1, [])
		}).pipe(Effect.catch((error) => rateLimited(error, [])))
	})

	// `sha` is any committish the caller names, not only a 40-hex sha — ref
	// resolution shares this call. It is encoded because an unencoded `..`
	// segment is normalised away by URL parsing, which would walk this
	// installation-wide token onto a repository the org never connected.
	const getCommit = Effect.fn("GithubAppClient.getCommit")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		sha: string,
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const response = yield* authedGet(
			config,
			token,
			`${config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(sha)}`,
		)
		// 404 (not in this repo), 422 ("No commit found for SHA") and the empty-repository 409
		// are answers, not failures: none, so the span stays Ok. Any other 409 still fails.
		const refused = statusOf(response)
		if (refused === 404 || refused === 422) return Option.none<GithubApiCommit>()
		if (refused === 409) {
			if (Str.includes("Git Repository is empty")(response.body)) return Option.none<GithubApiCommit>()
			return yield* failure(response, "Get commit", "repository")
		}
		// A blocked repository fails as the anticipated domain error, so the span stays out of error tracking.
		if (!isOk(response))
			return yield* failure(response, "Get commit", "repository").pipe(
				Effect.mapError(toRepositoryListingError),
			)
		const json = yield* parseJson(response, "Get commit")
		return yield* decodeCommit(json).pipe(
			Effect.mapBoth({
				onSuccess: Option.some,
				onFailure: (cause) => new GithubAppError({ message: "Unexpected commit payload", cause }),
			}),
		)
	})

	/** The repository's size as GitHub reports it (`size`, in KiB): the packed history, before any clone. */
	const getRepositorySizeKib = Effect.fn("GithubAppClient.getRepositorySizeKib")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const response = yield* authedGet(config, token, repoBase(config, owner, repo))
		if (!isOk(response)) return yield* failure(response, "Get repository", "repository")
		const json = yield* parseJson(response, "Get repository")
		return yield* decodeRepositorySize(json).pipe(
			Effect.mapBoth({
				onSuccess: (body) => body.size,
				onFailure: (cause) => new GithubAppError({ message: "Unexpected repository payload", cause }),
			}),
		)
	})

	// One page of the rule suites a repository's rulesets failed, newest first. Needs the
	// repository's Administration: read; `timePeriod` is GitHub's own window (hour, day, week).
	const listFailedRuleSuites = Effect.fn("GithubAppClient.listFailedRuleSuites")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		timePeriod: "hour" | "day" | "week",
		page: number,
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const params = new URLSearchParams({
			rule_suite_result: "fail",
			time_period: timePeriod,
			per_page: String(PER_PAGE),
			page: String(page),
		})
		const response = yield* authedGet(
			config,
			token,
			`${config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/rulesets/rule-suites?${params.toString()}`,
		)
		if (!isOk(response)) return yield* failure(response, "List rule suites", "repository")
		const json = yield* parseJson(response, "List rule suites")
		return yield* decodeRuleSuiteList(json).pipe(
			Effect.mapError(
				(cause) => new GithubAppError({ message: "Unexpected rule suites payload", cause }),
			),
		)
	})

	const getRuleSuite = Effect.fn("GithubAppClient.getRuleSuite")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		ruleSuiteId: number,
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const response = yield* authedGet(
			config,
			token,
			`${config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/rulesets/rule-suites/${ruleSuiteId}`,
		)
		if (!isOk(response)) return yield* failure(response, "Get rule suite", "repository")
		const json = yield* parseJson(response, "Get rule suite")
		return yield* decodeRuleSuiteDetail(json).pipe(
			Effect.mapError(
				(cause) => new GithubAppError({ message: "Unexpected rule suite payload", cause }),
			),
		)
	})

	return {
		listInstallationRepositories,
		listBranches,
		listCommits,
		getCommit,
		getRepositorySizeKib,
		listFailedRuleSuites,
		getRuleSuite,
	}
}

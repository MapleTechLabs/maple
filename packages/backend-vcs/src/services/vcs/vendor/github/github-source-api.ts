import {
	Number as N,
	Array as Arr,
	Effect,
	Option,
	Ref,
	Semaphore,
	Schema,
	Stream,
	String as Str,
} from "effect"
import { GithubAppError } from "./github-app-errors"
import { PER_PAGE } from "./github-pagination"
import {
	type GithubAnswer,
	statusOf,
	isOk,
	tokenAuth,
	REQUEST_TIMEOUT,
	type ResolvedAppConfig,
	failure,
	parseJson,
	repoBase,
	type GithubTransport,
} from "./github-app-transport"

// GitHub's cap on the files one comparison lists.
const MAX_COMPARE_FILES = 300

/** A body as text, failing with `tooLarge` once it passes `maxBytes` instead of buffering on. */
const readTextWithin = <E>(
	body: Stream.Stream<Uint8Array, E>,
	maxBytes: number,
	tooLarge: () => E,
): Effect.Effect<string, E> =>
	Effect.suspend(() => {
		const decoder = new TextDecoder()
		return body.pipe(
			Stream.runFoldEffect(
				() => ({ text: "", bytes: 0 }),
				(read, chunk: Uint8Array) =>
					N.sum(read.bytes, chunk.byteLength) > maxBytes
						? Effect.fail(tooLarge())
						: Effect.succeed({
								text: `${read.text}${decoder.decode(chunk, { stream: true })}`,
								bytes: N.sum(read.bytes, chunk.byteLength),
							}),
			),
			Effect.map((read) => `${read.text}${decoder.decode()}`),
		)
	})

/** GitHub answers 422 to a query with an unclosed quote. Code search ignores quotes, so they go. */
const dropUnclosedQuotes = (query: string) =>
	/^[^"]*(?:"[^"]*"[^"]*)*$/.test(query) ? query : Str.replaceAll('"', " ")(query)

const GithubApiGitCommit = Schema.Struct({
	sha: Schema.String,
	html_url: Schema.optionalKey(Schema.String),
	tree: Schema.Struct({ sha: Schema.String }),
})
const GithubApiGitTree = Schema.Struct({ sha: Schema.String })
const GithubApiGitTreeListing = Schema.Struct({
	tree: Schema.Array(
		Schema.Struct({ path: Schema.String, mode: Schema.String, type: Schema.String, sha: Schema.String }),
	),
})

/** Git's well-known hash of a tree with no entries. */
const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
/** Reads one truncated tree's walk may make: a monorepo needs one per directory it splits. */
const MAX_TREE_WALK_READS = 400
/**
 * Entries a walk holds at most: 1.5 times GitHub's 100,000 per read, about 60 MB of heap with the
 * caller's copy, well inside a Worker's 128 MB.
 */
const MAX_TREE_WALK_ENTRIES = 150_000
const TREE_WALK_CONCURRENCY = 4
/** A recursive listing; `size` is set on blobs only, `truncated` when GitHub cut the listing short. */
const GithubApiRecursiveTree = Schema.Struct({
	sha: Schema.String,
	truncated: Schema.Boolean,
	tree: Schema.Array(
		Schema.Struct({
			path: Schema.String,
			type: Schema.String,
			sha: Schema.String,
			size: Schema.optionalKey(Schema.Number),
		}),
	),
})
export type GithubRecursiveTree = typeof GithubApiRecursiveTree.Type

// `status` says how the two commits relate: `ahead` or `identical` when base is an ancestor of
// head, `behind` or `diverged` otherwise (a force-push or a rebase).
const GithubApiComparison = Schema.Struct({
	status: Schema.Literals(["ahead", "behind", "diverged", "identical"]),
	files: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				filename: Schema.String,
				previous_filename: Schema.optionalKey(Schema.String),
				status: Schema.String,
				patch: Schema.optionalKey(Schema.String),
			}),
		),
	),
})
export type GithubApiComparison = typeof GithubApiComparison.Type

const GithubCodeSearchResponseSchema = Schema.Struct({
	items: Schema.Array(
		Schema.Struct({
			path: Schema.String,
			sha: Schema.String,
			html_url: Schema.String,
			text_matches: Schema.optionalKey(
				Schema.Array(
					Schema.Struct({
						fragment: Schema.String,
					}),
				),
			),
		}),
	),
})

const GithubContentFileSchema = Schema.Struct({
	type: Schema.Literal("file"),
	path: Schema.String,
	sha: Schema.String,
	size: Schema.Number,
	html_url: Schema.NullOr(Schema.String),
	encoding: Schema.String,
	content: Schema.String,
})
type GithubContentFile = typeof GithubContentFileSchema.Type

const decodeGitCommit = Schema.decodeUnknownEffect(GithubApiGitCommit)
const decodeGitTreeListing = Schema.decodeUnknownEffect(GithubApiGitTreeListing)
const decodeRecursiveTree = Schema.decodeUnknownEffect(GithubApiRecursiveTree)
const decodeComparison = Schema.decodeUnknownEffect(GithubApiComparison)
const decodeCodeSearch = Schema.decodeUnknownEffect(GithubCodeSearchResponseSchema)
const decodeContentFile = Schema.decodeUnknownEffect(GithubContentFileSchema)

export const makeSourceApi = ({
	resolveConfig,
	mintInstallationToken,
	authedGet,
	authedSend,
	sendJson,
	githubHttp,
	apiHeaders,
	answerOf,
	evictIfRejected,
	sameOriginRedirect,
}: GithubTransport) => {
	/**
	 * One commit on top of `parentSha` that writes `files`, then a fast-forward of `branch` to it.
	 * Needs `contents: write`. The ref update is never forced: a branch that moved since the
	 * parent was read answers 422, and the caller says so instead of overwriting someone's push.
	 */
	const commitFiles = Effect.fn("GithubAppClient.commitFiles")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		input: {
			readonly branch: string
			readonly parentSha: string
			readonly message: string
			readonly files: ReadonlyArray<{ readonly path: string; readonly content: string }>
		},
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const base = repoBase(config, owner, repo)
		const parentResponse = yield* authedGet(config, token, `${base}/git/commits/${input.parentSha}`)
		if (!isOk(parentResponse)) return yield* failure(parentResponse, "Read parent commit", "repository")
		const gitCommitJson = yield* parseJson(parentResponse, "Read parent commit")
		const parent = yield* decodeGitCommit(gitCommitJson).pipe(
			Effect.mapError((cause) => new GithubAppError({ message: "Unexpected commit payload", cause })),
		)
		// An edited file keeps its mode (an executable stays executable); only a new file is
		// 100644. Walked one directory at a time, since a recursive listing truncates.
		const trees = new Map<string, (typeof GithubApiGitTreeListing.Type)["tree"]>()
		const listTree = Effect.fnUntraced(function* (sha: string) {
			const cached = trees.get(sha)
			if (cached !== undefined) return cached
			const response = yield* authedGet(config, token, `${base}/git/trees/${sha}`)
			if (!isOk(response)) return yield* failure(response, "Read tree", "repository")
			const gitTreeListingJson = yield* parseJson(response, "Read tree")
			const listing = yield* decodeGitTreeListing(gitTreeListingJson).pipe(
				Effect.mapError((cause) => new GithubAppError({ message: "Unexpected tree payload", cause })),
			)
			trees.set(sha, listing.tree)
			return listing.tree
		})
		const modeOf = (path: string) => {
			const parts = Str.split(path, "/")
			const descend = (i: number, sha: string): Effect.Effect<string, GithubAppError> => {
				const part = parts[i]
				if (part === undefined) return Effect.succeed("100644")
				return listTree(sha).pipe(
					Effect.flatMap((tree) => {
						const found = Arr.findFirst(tree, (candidate) => candidate.path === part)
						if (Option.isNone(found)) return Effect.succeed("100644")
						const entry = found.value
						if (i === N.decrement(parts.length)) {
							if (entry.mode !== "100644" && entry.mode !== "100755")
								return Effect.fail(
									new GithubAppError({
										message: `${path} is not a regular file (mode ${entry.mode}); it is not edited`,
										scope: "repository",
									}),
								)
							return Effect.succeed(entry.mode)
						}
						// A symlink or submodule in the middle of the path would be written through, or replaced.
						if (entry.type !== "tree")
							return Effect.fail(
								new GithubAppError({
									message: `${path} passes through ${Arr.join(parts.slice(0, N.increment(i)), "/")}, which is not a directory (mode ${entry.mode}); it is not edited`,
									scope: "repository",
								}),
							)
						return descend(N.increment(i), entry.sha)
					}),
				)
			}
			return descend(0, parent.tree.sha)
		}
		const modes = yield* Effect.forEach(input.files, (file) => modeOf(file.path))
		const tree = yield* sendJson(
			externalInstallationId,
			"POST",
			() => `${base}/git/trees`,
			{
				base_tree: parent.tree.sha,
				tree: Arr.map(input.files, (file, i) => ({
					path: file.path,
					mode: modes[i] ?? "100644",
					type: "blob",
					content: file.content,
				})),
			},
			"Create tree",
			GithubApiGitTree,
		)
		const commit = yield* sendJson(
			externalInstallationId,
			"POST",
			() => `${base}/git/commits`,
			{ message: input.message, tree: tree.sha, parents: [input.parentSha] },
			"Create commit",
			GithubApiGitCommit,
		)
		const refResponse = yield* authedSend(
			"PATCH",
			token,
			`${base}/git/refs/heads/${Arr.join(
				Arr.map(Str.split(input.branch, "/"), (part) => encodeURIComponent(part)),
				"/",
			)}`,
			{ sha: commit.sha, force: false },
			"Update branch",
		)
		if (!isOk(refResponse)) return yield* failure(refResponse, "Update branch", "repository")
		return { sha: commit.sha, htmlUrl: commit.html_url ?? null }
	})

	/**
	 * A three-dot comparison: the files `head` changed since its merge base with `base`, and how
	 * the two commits relate. GitHub lists at most 300 files, on the first page only, so
	 * `truncated` says the list may be partial.
	 */
	const compareCommits = Effect.fn("GithubAppClient.compareCommits")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		base: string,
		head: string,
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const response = yield* authedGet(
			config,
			token,
			`${config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?per_page=${PER_PAGE}`,
		)
		if (!isOk(response)) return yield* failure(response, "Compare commits", "repository")
		const comparisonJson = yield* parseJson(response, "Compare commits")
		const decoded = yield* decodeComparison(comparisonJson).pipe(
			Effect.mapError(
				(cause) => new GithubAppError({ message: "Unexpected comparison payload", cause }),
			),
		)
		const files = decoded.files ?? []
		return { status: decoded.status, files, truncated: files.length >= MAX_COMPARE_FILES }
	})

	const searchCode = Effect.fn("GithubAppClient.searchCode")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		queryText: string,
		path: string | undefined,
		limit: number,
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const query = Arr.join(
			Arr.filter(
				[dropUnclosedQuotes(queryText), `repo:${owner}/${repo}`, path ? `path:${path}` : undefined],
				(part): part is string => part !== undefined,
			),
			" ",
		)
		const params = new URLSearchParams({ q: query, per_page: String(limit), page: "1" })
		const response = yield* authedGet(
			config,
			token,
			`${config.apiBaseUrl}/search/code?${params.toString()}`,
			"application/vnd.github.text-match+json",
		)
		if (!isOk(response)) return yield* failure(response, "Search code", "repository")
		const json = yield* parseJson(response, "Search code")
		return yield* decodeCodeSearch(json).pipe(
			Effect.mapError(
				(cause) => new GithubAppError({ message: "Unexpected code search payload", cause }),
			),
		)
	})

	const getSourceFile = Effect.fn("GithubAppClient.getSourceFile")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		path: string,
		ref: string,
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const encodedPath = Arr.join(
			Arr.map(Str.split(path, "/"), (part) => encodeURIComponent(part)),
			"/",
		)
		const params = new URLSearchParams({ ref })
		const response = yield* authedGet(
			config,
			token,
			`${config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}?${params.toString()}`,
		)
		// A path absent at that ref (rule files most repos lack, files a PR deletes) is none.
		if (statusOf(response) === 404) return Option.none<GithubContentFile>()
		if (!isOk(response)) return yield* failure(response, "Get repository file", "repository")
		const json = yield* parseJson(response, "Get repository file")
		return yield* decodeContentFile(json).pipe(
			Effect.mapBoth({
				onSuccess: Option.some,
				onFailure: (cause) =>
					new GithubAppError({ message: "Unexpected repository file payload", cause }),
			}),
		)
	})

	/** Every entry under a commit's tree in one call; GitHub truncates past 100,000 entries or 7 MB. */
	const getRecursiveTree = Effect.fn("GithubAppClient.getRecursiveTree")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		treeish: string,
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const response = yield* authedGet(
			config,
			token,
			`${config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(treeish)}?recursive=1`,
		)
		if (statusOf(response) === 404) {
			// GitHub 404s the recursive tree of a commit whose tree is git's empty tree.
			const commit = yield* authedGet(
				config,
				token,
				`${config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits/${encodeURIComponent(treeish)}`,
			)
			const treeSha = isOk(commit)
				? yield* parseJson(commit, "Read commit").pipe(
						Effect.flatMap(decodeGitCommit),
						Effect.map((decoded) => decoded.tree.sha),
						Effect.orElseSucceed(() => undefined),
					)
				: undefined
			if (treeSha === EMPTY_TREE_SHA)
				return {
					sha: EMPTY_TREE_SHA,
					truncated: false,
					tree: [],
				} satisfies GithubRecursiveTree
		}
		if (!isOk(response)) return yield* failure(response, "Read tree", "repository")
		const listing = yield* decodeTreeResponse(response)
		if (!listing.truncated) return listing
		// Too large for one read (a monorepo): list it again subtree by subtree.
		const walked = yield* walkTree(
			config,
			token,
			`${config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
			listing.sha,
		)
		yield* Effect.annotateCurrentSpan({
			"maple.github.tree_walk.reads": walked.reads,
			"maple.github.tree_walk.truncated": walked.truncated,
		})
		return {
			sha: listing.sha,
			truncated: walked.truncated,
			tree: walked.tree,
		} satisfies GithubRecursiveTree
	})

	const decodeTreeResponse = (response: GithubAnswer) =>
		parseJson(response, "Read tree").pipe(
			Effect.flatMap((json) =>
				decodeRecursiveTree(json).pipe(
					Effect.mapError(
						(cause) => new GithubAppError({ message: "Unexpected tree payload", cause }),
					),
				),
			),
		)

	/**
	 * A tree GitHub truncates, read as its direct entries plus one recursive read per subtree,
	 * descending further only into a subtree that is itself truncated. Bounded in reads and
	 * entries; past either bound the listing is reported truncated, never as complete.
	 */
	const walkTree = Effect.fnUntraced(function* (
		config: ResolvedAppConfig,
		token: string,
		base: string,
		rootSha: string,
	) {
		const reads = yield* Ref.make(0)
		const entries = yield* Ref.make(0)
		// One gate for the whole walk: nested walks would otherwise multiply the reads in flight.
		// A read never recurses, so holding its permit cannot starve a nested one.
		const gate = yield* Semaphore.make(TREE_WALK_CONCURRENCY)
		const readOnce = Effect.fnUntraced(function* (sha: string, recursive: boolean) {
			const count = yield* Ref.updateAndGet(reads, N.increment)
			if (count > MAX_TREE_WALK_READS) return Option.none<GithubRecursiveTree>()
			// Past the entry cap the answer is already truncated; spend no more reads on it.
			if ((yield* Ref.get(entries)) > MAX_TREE_WALK_ENTRIES) return Option.none<GithubRecursiveTree>()
			const response = yield* authedGet(
				config,
				token,
				`${base}/git/trees/${encodeURIComponent(sha)}${recursive ? "?recursive=1" : ""}`,
			)
			if (!isOk(response)) return yield* failure(response, "Read tree", "repository")
			const listing = yield* decodeTreeResponse(response)
			// A truncated recursive read is discarded and re-listed level by level, so it is not held.
			const held = recursive && listing.truncated ? 0 : listing.tree.length
			const total = yield* Ref.updateAndGet(entries, (n) => N.sum(n, held))
			return total > MAX_TREE_WALK_ENTRIES ? Option.none<GithubRecursiveTree>() : Option.some(listing)
		})
		const read = (sha: string, recursive: boolean) => gate.withPermit(readOnce(sha, recursive))
		type Walked = { readonly tree: GithubRecursiveTree["tree"]; readonly truncated: boolean }
		const under = (prefix: string, walked: Walked): Walked => ({
			truncated: walked.truncated,
			tree: Arr.map(walked.tree, (entry) => ({ ...entry, path: `${prefix}${entry.path}` })),
		})
		const cut: Walked = { tree: [], truncated: true }
		const walk = (sha: string): Effect.Effect<Walked, GithubAppError> =>
			read(sha, false).pipe(
				Effect.flatMap(
					Option.match({
						onNone: () => Effect.succeed(cut),
						onSome: (level) =>
							Effect.forEach(
								Arr.filter(level.tree, (entry) => entry.type === "tree"),
								(dir) =>
									read(dir.sha, true).pipe(
										Effect.flatMap(
											Option.match({
												onNone: () => Effect.succeed(cut),
												onSome: (sub) =>
													sub.truncated
														? walk(dir.sha)
														: Effect.succeed<Walked>({
																tree: sub.tree,
																truncated: false,
															}),
											}),
										),
										Effect.map((walked) => under(`${dir.path}/`, walked)),
									),
								{ concurrency: TREE_WALK_CONCURRENCY },
							).pipe(
								Effect.map((subtrees): Walked => ({
									truncated: level.truncated || Arr.some(subtrees, (s) => s.truncated),
									tree: [...level.tree, ...Arr.flatMap(subtrees, (s) => s.tree)],
								})),
							),
					}),
				),
			)
		const walked = yield* walk(rootSha)
		const attempted = yield* Ref.get(reads)
		return { ...walked, reads: N.min(attempted, MAX_TREE_WALK_READS) }
	})

	/**
	 * One blob's bytes as text, by its sha; unlike the contents API it serves files up to 100 MB.
	 * Read raw, so a large lockfile is never held as base64 JSON as well, and never past `maxBytes`.
	 */
	const getBlobText = Effect.fn("GithubAppClient.getBlobText")(function* (
		externalInstallationId: string,
		owner: string,
		repo: string,
		sha: string,
		maxBytes: number,
	) {
		const config = yield* resolveConfig
		const token = yield* mintInstallationToken(externalInstallationId)
		const url = `${config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(sha)}`
		const open = (path: string) =>
			githubHttp(tokenAuth(token), apiHeaders("application/vnd.github.raw+json"))
				.stream({ path })
				.pipe(
					Effect.map((blob) => ({ _tag: "Blob" as const, blob })),
					Effect.catch((error) =>
						answerOf(error, "Could not read the blob").pipe(
							Effect.tap((answer) => evictIfRejected(token, answer)),
							Effect.map((answer) => ({ _tag: "Refused" as const, answer })),
						),
					),
				)
		const first = yield* open(url)
		// A renamed repository redirects within the API host; follow it once with the token.
		const next = first._tag === "Refused" ? sameOriginRedirect(first.answer, url) : undefined
		const result = next === undefined ? first : yield* open(next)
		if (result._tag === "Refused") return yield* failure(result.answer, "Read blob", "repository")
		const blob = result.blob
		// The kit's timeout ends with the headers; a body that stalls gets its own deadline.
		return yield* readTextWithin(
			blob.body.pipe(
				Stream.mapError((cause) => new GithubAppError({ message: "Could not read the blob", cause })),
			),
			maxBytes,
			() => new GithubAppError({ message: `The blob is larger than ${maxBytes} bytes` }),
		).pipe(
			Effect.timeoutOrElse({
				duration: REQUEST_TIMEOUT,
				orElse: () => Effect.fail(new GithubAppError({ message: "Reading the blob timed out" })),
			}),
		)
	})

	return {
		compareCommits,
		commitFiles,
		searchCode,
		getSourceFile,
		getRecursiveTree,
		getBlobText,
	}
}

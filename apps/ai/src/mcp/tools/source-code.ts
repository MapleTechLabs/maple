import { Number as Num, Array as Arr, Effect, Schema, String as Str, Option } from "effect"
import { CurrentMcpTenant } from "../tenant"
import { VcsSourceService } from "@maple/backend-vcs/VcsSourceService"
import { McpInvalidInputError, type McpToolRegistrar } from "./types"
import { fromVcsLookupError } from "../lib/source-errors"
import * as P from "../lib/params"
import { doc, type DocBlock } from "../lib/tool-doc"

const MAX_FILE_LINES = 400
const MAX_FILE_CHARS = 40_000
const MAX_SNIPPET_CHARS = 2_000

/** GitHub-backed reads: they reach outside Maple's own data. */
const HINTS = { readOnly: true, openWorld: true } as const

/** Maple's own agents only, the bot included: the org's source is not for third-party MCP clients. */
const AGENT = "agent" as const

const unsafePath = (path: string): boolean =>
	Str.startsWith("/")(path) || Arr.some(Str.split("/")(path), (segment) => segment === "..")

const REPOSITORY = P.text("Connected repository in owner/name form")

/** Matches whose line numbers are looked up: each costs one file read against the rate limit. */
const LINE_LOOKUP_MATCHES = 3
const MAX_LINES_PER_MATCH = 5
/** Characters GitHub code search drops from a query, so a query leaning on them can miss. */
const IGNORED_PUNCTUATION = /[.,:;/\\`'"=*!?#$&+^|~<>(){}[\]@]/

/** GitHub's `path:` qualifier names a directory; a file path splits into `path:` plus `filename:`. */
export const splitSearchPath = (raw: string): { readonly dir?: string; readonly filename?: string } => {
	const path = Str.replace(/\/+$/, "")(Str.replace(/^\.\//, "")(Str.trim(raw)))
	const slash = path.lastIndexOf("/")
	const base = Str.slice(Num.increment(slash))(path)
	if (!Str.includes(".")(base)) return path === "" ? {} : { dir: path }
	return slash === -1 ? { filename: base } : { dir: Str.slice(0, slash)(path), filename: base }
}

/** 1-based lines holding the query, else the first snippet line; at most a few. */
export const matchLines = (content: string, query: string, snippet: string | undefined): Array<number> => {
	const lines = Str.split("\n")(content)
	const find = (needle: string) =>
		Arr.flatMap(lines, (line, i) =>
			Str.includes(needle)(Str.toLowerCase(line)) ? [Num.increment(i)] : [],
		)
	const byQuery = find(Str.toLowerCase(query))
	if (byQuery.length > 0) return byQuery.slice(0, MAX_LINES_PER_MATCH)
	const anchor = snippet
		?.split("\n")
		.find((line) => Str.trim(line).length > 0)
		?.trim()
		.toLowerCase()
	return anchor === undefined ? [] : find(anchor).slice(0, MAX_LINES_PER_MATCH)
}

export function registerSourceCodeTools(server: McpToolRegistrar) {
	server.define({
		name: "list_source_repositories",
		title: "List Source Repositories",
		description:
			"List source repositories connected to this Maple organization. Use before source investigation when telemetry does not identify an exact vcs.repository.url.full. Returns only repositories the organization's GitHub App installation can access.",
		parameters: Schema.Struct({}),
		hints: HINTS,
		permission: "telemetry:read",
		audience: AGENT,
		phrases: ["Listing repositories"],
		handler: Effect.fn("McpTool.listSourceRepositories")(function* () {
			const tenant = yield* CurrentMcpTenant
			const source = yield* VcsSourceService
			const repositories = yield* source
				.listRepositories(tenant.orgId)
				.pipe(Effect.mapError(fromVcsLookupError("list_source_repositories")))
			return {
				repositories: Arr.map(repositories, (repo) => ({
					provider: repo.provider,
					fullName: repo.fullName,
					trackedBranch: repo.trackedBranch,
					defaultBranch: repo.defaultBranch,
					htmlUrl: repo.htmlUrl,
					isPrivate: repo.isPrivate,
					isArchived: repo.isArchived,
					...(repo.syncStatus === "error"
						? { syncError: repo.lastSyncError ?? "the last sync failed" }
						: undefined),
				})),
			}
		}),
		render: (output) => ({
			title: `Connected source repositories (${output.repositories.length})`,
			...(output.repositories.length === 0
				? {
						empty: {
							message:
								"No repositories are visible to this organization's GitHub App installation.",
							hints: [
								"Grant the installation access to the repository in GitHub, or connect GitHub in Maple settings.",
							],
						},
					}
				: undefined),
			blocks:
				output.repositories.length === 0
					? []
					: [
							doc.list(
								Arr.map(
									output.repositories,
									(repo) =>
										`${repo.fullName}: tracked ref \`${repo.trackedBranch}\`${repo.isArchived ? " (archived)" : ""}${repo.syncError === undefined ? "" : `. NOT SYNCING: ${repo.syncError}. Reads of it may fail; grant the GitHub App access to it again.`}`,
								),
							),
						],
		}),
	})

	server.define({
		name: "search_source_code",
		title: "Search Source Code",
		description:
			"Search one connected repository through GitHub's code search: an index of the default branch only (GitHub offers no branch or ref for it), matched on whole tokens with punctuation ignored, not regex, and rate limited. It finds where a symbol or message lives, not what was deployed. Use exact exception text, function or class names, routes, span names or log fragments from telemetry, then read_source_file on promising paths. The repository comes from telemetry (vcs.repository.url.full) or list_source_repositories.",
		parameters: Schema.Struct({
			repository: REPOSITORY,
			query: P.text("Plain code or text to search for, without repo:, org: or user: qualifiers"),
			path: P.optionalText("Directory prefix or file path to restrict the search to"),
			limit: P.limit({ default: 10, max: 20, noun: "matches" }),
		}),
		hints: HINTS,
		permission: "telemetry:read",
		audience: AGENT,
		untrustedOutput: true,
		phrases: ["Searching the code", "Searching source code"],
		handler: Effect.fn("McpTool.searchSourceCode")(function* ({ repository, query, path, limit }) {
			const trimmed = Str.trim(query)
			if (!trimmed || trimmed.length > 256 || /(?:^|\s)(?:repo|org|user):/i.test(trimmed)) {
				return yield* new McpInvalidInputError({
					message:
						"query must be 1-256 characters of plain source text without repo:, org:, or user: qualifiers",
					parameter: "query",
				})
			}
			// The path becomes search qualifiers, so a space in it would start a qualifier of its own.
			if (path !== undefined && (unsafePath(path) || /\s/.test(Str.trim(path)))) {
				return yield* new McpInvalidInputError({
					message: "path must be repository-relative and contain no whitespace",
					parameter: "path",
				})
			}
			const tenant = yield* CurrentMcpTenant
			const source = yield* VcsSourceService
			const repo = Str.trim(repository)
			const { dir, filename } = path === undefined ? {} : splitSearchPath(path)
			const matches = yield* source
				.searchCode(
					tenant.orgId,
					repo,
					filename === undefined ? trimmed : `${trimmed} filename:${filename}`,
					{
						...Option.match(Option.fromUndefinedOr(dir), {
							onNone: () => undefined,
							onSome: (dir) => ({ path: dir }),
						}),
						limit,
					},
				)
				.pipe(Effect.mapError(fromVcsLookupError("search_source_code")))
			// Code search returns no line numbers; read the top files to find them. Best effort.
			const lines = yield* Effect.forEach(
				matches.slice(0, LINE_LOOKUP_MATCHES),
				(match) =>
					source.readFile(tenant.orgId, repo, match.path).pipe(
						Effect.map((file) => matchLines(file.content, trimmed, match.snippets[0])),
						Effect.orElseSucceed((): Array<number> => []),
					),
				{ concurrency: LINE_LOOKUP_MATCHES },
			)
			return {
				repository: repo,
				query: trimmed,
				...Option.match(Option.fromUndefinedOr(path), {
					onNone: () => undefined,
					onSome: (path) => ({ path }),
				}),
				matches: Arr.map(matches, (match, i) => {
					const found = lines[i] ?? []
					return {
						path: match.path,
						sha: match.sha,
						htmlUrl: match.htmlUrl,
						snippets: Arr.map(match.snippets.slice(0, 2), (snippet) =>
							Str.slice(0, MAX_SNIPPET_CHARS)(snippet),
						),
						...(found.length === 0 ? undefined : { lines: found }),
					}
				}),
			}
		}),
		render: (output) => ({
			title: `Source search: ${output.repository}`,
			scope: [
				["Query", `\`${output.query}\``],
				["Path", output.path],
			],
			...(output.matches.length === 0
				? {
						empty: {
							message: "No matching source files found.",
							hints: [
								"Search a shorter, distinctive fragment (a symbol or a literal from the message), or drop the path filter.",
								...(IGNORED_PUNCTUATION.test(output.query)
									? [
											"GitHub code search ignores punctuation such as . : / ( ) and quotes, so search the words around it.",
										]
									: []),
								...(output.path === undefined
									? []
									: [
											"The path filter is a directory prefix (or a file name) on the default branch; a path that only exists on another branch matches nothing.",
										]),
							],
						},
					}
				: undefined),
			blocks: Arr.flatMap(output.matches, (match): Array<DocBlock> => [
				doc.heading(match.path),
				doc.fields([
					["Blob", `\`${match.sha}\``],
					["URL", match.htmlUrl],
					["Lines", match.lines?.join(", ")],
				]),
				...Arr.map(match.snippets, (snippet) => doc.untrusted(snippet)),
			]),
			next: Arr.map(output.matches.slice(0, 3), (match) =>
				doc.next(
					"read_source_file",
					{
						repository: output.repository,
						path: match.path,
						...Option.match(Option.fromUndefinedOr(match.lines?.[0]), {
							onNone: () => undefined,
							onSome: (value) => ({
								start_line: Num.ReducerMax.combine(1, Num.subtract(value, 20)),
							}),
						}),
					},
					"read the file",
				),
			),
		}),
	})

	server.define({
		name: "read_source_file",
		title: "Read Source File",
		description:
			"Read a line range from a file in one connected repository, through GitHub. For incident causality pass the deployed commit SHA from telemetry as `ref`; otherwise the tracked branch is read and the result is not proof of deployed code.",
		parameters: Schema.Struct({
			repository: REPOSITORY,
			path: P.text("Repository-relative file path"),
			ref: P.optionalText(
				"Branch, tag, or preferably the deployed commit SHA (the service's vcs.ref.head.revision). Default: the repository's tracked branch. A service version such as 0.0.22 is not a git ref",
			),
			start_line: P.optionalNumber("First line to return, 1-based"),
			end_line: P.optionalNumber(`Last line to return; at most ${MAX_FILE_LINES} lines per call`),
		}),
		hints: HINTS,
		permission: "telemetry:read",
		audience: AGENT,
		untrustedOutput: true,
		phrases: ["Reading a source file", "Reading the code"],
		handler: Effect.fn("McpTool.readSourceFile")(function* ({
			repository,
			path,
			ref,
			start_line,
			end_line,
		}) {
			const filePath = Str.trim(path)
			if (!filePath || unsafePath(filePath)) {
				return yield* new McpInvalidInputError({
					message: "path must be repository-relative",
					parameter: "path",
				})
			}
			const start = Num.ReducerMax.combine(1, Math.floor(start_line ?? 1))
			const requestedEnd = Math.floor(end_line ?? Num.decrement(Num.sum(start, MAX_FILE_LINES)))
			if (requestedEnd < start) {
				return yield* new McpInvalidInputError({
					message: "end_line must be greater than or equal to start_line",
					parameter: "end_line",
				})
			}
			const end = Num.ReducerMin.combine(requestedEnd, Num.decrement(Num.sum(start, MAX_FILE_LINES)))
			const tenant = yield* CurrentMcpTenant
			const source = yield* VcsSourceService
			const file = yield* source
				.readFile(tenant.orgId, Str.trim(repository), filePath, ref)
				.pipe(Effect.mapError(fromVcsLookupError("read_source_file")))
			if (Str.includes("\u0000")(file.content)) {
				return yield* new McpInvalidInputError({
					message: "The requested file is binary and cannot be read as source text",
					parameter: "path",
				})
			}
			const split = Str.split("\n")(file.content)
			// A trailing newline ends the last line; it does not start another.
			const allLines = split.at(-1) === "" ? split.slice(0, -1) : split
			// Whole lines up to the character budget, so every returned line keeps its number.
			const candidates = allLines.slice(Num.decrement(start), end)
			// Characters spent before each line: every line costs its length plus a newline.
			const spentBefore = Arr.scan(candidates, 0, (chars, line) =>
				Num.increment(Num.sum(chars, line.length)),
			)
			const lines = Arr.takeWhile(
				candidates,
				(line, index) =>
					index === 0 || Num.sum(spentBefore[index] ?? 0, line.length) <= MAX_FILE_CHARS,
			)
			const endLine = Num.decrement(Num.sum(start, lines.length))
			return {
				repository: Str.trim(repository),
				path: file.path,
				ref: file.ref,
				sha: file.sha,
				htmlUrl: file.htmlUrl,
				startLine: start,
				endLine,
				totalLines: allLines.length,
				truncated: endLine < allLines.length,
				lines,
			}
		}),
		render: (output) => ({
			title: `${output.repository}/${output.path}`,
			scope: [
				["Ref", `\`${output.ref}\``],
				["Blob", `\`${output.sha}\``],
				[
					"Lines",
					`${output.startLine}-${output.endLine}/${output.totalLines}${output.truncated ? " · truncated" : ""}`,
				],
			],
			...(output.lines.length === 0
				? {
						empty: {
							message: `The file has ${output.totalLines} lines; line ${output.startLine} is past its end.`,
						},
					}
				: undefined),
			blocks: [
				doc.fields([["URL", output.htmlUrl]]),
				...(output.lines.length === 0
					? []
					: [
							doc.untrusted(
								Arr.join(
									Arr.map(
										output.lines,
										(line, index) => `${Num.sum(output.startLine, index)}: ${line}`,
									),
									"\n",
								),
							),
						]),
			],
			...(output.truncated && output.lines.length > 0
				? {
						next: [
							doc.next(
								"read_source_file",
								{
									repository: output.repository,
									path: output.path,
									ref: output.ref,
									start_line: Num.increment(output.endLine),
								},
								"the lines after this range",
							),
						],
					}
				: undefined),
		}),
	})
}

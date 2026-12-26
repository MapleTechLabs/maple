import {
	mentionsReviewer,
	mergeStepTickChanges,
	parseReplyCommand,
	PR_REVIEW_COMMENT_MARKER_PREFIX,
	type VcsSyncJob,
} from "@maple/domain/http"
import { Number as N, Effect, Option, Schema, String as Str, Array as Arr } from "effect"
import { QUEUE_MESSAGE_LIMIT_BYTES } from "@maple/backend-vcs/VcsSyncQueue"
import { timestampMs } from "@maple/backend-platform/time"
import { GITHUB_PROVIDER as PROVIDER } from "./github-connection"
import { decodeGitShaOption, finiteOrNull } from "./github-provider-values"
import { parsePayload } from "./github-webhook-payload"

// Reserve 32 KB under Cloudflare Queues' 128,000-byte single-message limit for the
// job envelope and metadata so large PR descriptions or comments never fail enqueue.
const PULL_BODY_MAX_BYTES = N.subtract(QUEUE_MESSAGE_LIMIT_BYTES, 32_000)
const PULL_TITLE_MAX_BYTES = 8_000
const encodeJsonSync = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** Trim text so its JSON-encoded UTF-8 byte length fits `maxEncodedBytes` without splitting surrogate pairs. */
const capQueueText = (text: string, maxEncodedBytes: number): string => {
	// Worst-case JSON escape (\u00xx) is 6 bytes per code unit, plus 2 quotes.
	if (N.sum(N.multiply(text.length, 6), 2) <= maxEncodedBytes) return text
	if (Buffer.byteLength(encodeJsonSync(text)) <= maxEncodedBytes) return text
	let low = 0
	let high = text.length
	while (low < high) {
		const mid = Math.ceil(N.divideUnsafe(N.sum(low, high), 2))
		const candidate = Str.slice(0, mid)(text)
		if (Buffer.byteLength(encodeJsonSync(candidate)) <= maxEncodedBytes) {
			low = mid
		} else {
			high = N.decrement(mid)
		}
	}
	if (
		low > 0 &&
		Option.exists(Str.charCodeAt(N.decrement(low))(text), (code) => code >= 0xd800 && code <= 0xdbff)
	) {
		low = N.decrement(low)
	}
	return Str.slice(0, low)(text)
}

const ISSUE_REF_PATTERN =
	/(?:maple-issue:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|https?:\/\/[^\s<>"')\]]*\/errors\/issues\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi
const MAX_PRESERVED_ISSUE_REFS = 20

/**
 * Cap a PR body for Cloudflare Queues while preserving any Maple issue references that fell past
 * the cut point so automatic issue linking and merge verification still see them.
 */
const capPullBody = (text: string, maxEncodedBytes: number): string => {
	const capped = capQueueText(text, maxEncodedBytes)
	if (capped.length === text.length) return capped
	const dropped = Str.slice(capped.length)(text)
	const preserved: Array<string> = []
	const seen = new Set<string>()
	for (const match of Str.matchAll(ISSUE_REF_PATTERN)(dropped)) {
		const ref = match[0]
		const key = Str.toLowerCase(ref)
		if (seen.has(key) || Str.includes(ref)(capped)) continue
		seen.add(key)
		preserved.push(ref)
		if (preserved.length >= MAX_PRESERVED_ISSUE_REFS) break
	}
	if (preserved.length === 0) return capped
	const suffix = `\n${Arr.join(preserved, "\n")}`
	const suffixBytes = Buffer.byteLength(encodeJsonSync(suffix))
	if (suffixBytes >= maxEncodedBytes) return capQueueText(suffix, maxEncodedBytes)
	return `${capQueueText(text, N.subtract(maxEncodedBytes, suffixBytes))}${suffix}`
}

// `pull_request` events. Only the fields the issue link and the verification
// window need: the PR's identity, its text (scanned for a Maple issue
// reference), and — the load-bearing part — whether this `closed` action was a
// merge or an abandonment.
const PullRequestPayload = Schema.Struct({
	action: Schema.String,
	number: Schema.Number,
	// On `edited`: what the edit changed. Only whether the base branch is among it is read.
	changes: Schema.optionalKey(Schema.Struct({ base: Schema.optionalKey(Schema.Unknown) })),
	pull_request: Schema.Struct({
		html_url: Schema.String,
		title: Schema.optionalKey(Schema.NullOr(Schema.String)),
		body: Schema.optionalKey(Schema.NullOr(Schema.String)),
		user: Schema.optionalKey(Schema.NullOr(Schema.Struct({ login: Schema.optionalKey(Schema.String) }))),
		author_association: Schema.optionalKey(Schema.String),
		merged: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
		merge_commit_sha: Schema.optionalKey(Schema.NullOr(Schema.String)),
		merged_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
		updated_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
		state: Schema.optionalKey(Schema.NullOr(Schema.String)),
		draft: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
		// The review's inputs. Optional so a payload that omits them (or a fixture
		// written before they were read) still maps to the issue-link job.
		head: Schema.optionalKey(
			Schema.Struct({
				sha: Schema.optionalKey(Schema.String),
				ref: Schema.optionalKey(Schema.String),
				repo: Schema.optionalKey(
					Schema.NullOr(Schema.Struct({ full_name: Schema.optionalKey(Schema.String) })),
				),
			}),
		),
		base: Schema.optionalKey(
			Schema.Struct({
				sha: Schema.optionalKey(Schema.String),
				ref: Schema.optionalKey(Schema.String),
			}),
		),
	}),
	repository: Schema.Struct({
		id: Schema.Number,
		full_name: Schema.String,
	}),
	installation: Schema.Struct({ id: Schema.Number }),
})

const CommentUser = Schema.Struct({ login: Schema.String, type: Schema.optionalKey(Schema.String) })

// `issue_comment`: a comment in a pull request's (or an issue's) conversation. Only the fields a
// reply needs; `issue.pull_request` is what says the issue is a pull request.
const IssueCommentPayload = Schema.Struct({
	action: Schema.String,
	issue: Schema.Struct({
		number: Schema.Number,
		html_url: Schema.String,
		pull_request: Schema.optionalKey(
			Schema.NullOr(Schema.Struct({ url: Schema.optionalKey(Schema.String) })),
		),
	}),
	comment: Schema.Struct({
		id: Schema.Number,
		body: Schema.optionalKey(Schema.NullOr(Schema.String)),
		html_url: Schema.String,
		user: Schema.NullOr(CommentUser),
		author_association: Schema.optionalKey(Schema.String),
	}),
	repository: Schema.Struct({ id: Schema.Number, full_name: Schema.String }),
	installation: Schema.Struct({ id: Schema.Number }),
	/** On `edited`: the body before the edit, which is how a ticked box is told from a re-render. */
	changes: Schema.optionalKey(
		Schema.Struct({ body: Schema.optionalKey(Schema.Struct({ from: Schema.String })) }),
	),
	/** Who did it; on `edited`, the editor rather than the comment's author. */
	sender: Schema.optionalKey(CommentUser),
})

// `pull_request_review_comment`: a comment on a line of the diff, possibly a reply in a thread.
const ReviewCommentPayload = Schema.Struct({
	action: Schema.String,
	pull_request: Schema.Struct({ number: Schema.Number }),
	comment: Schema.Struct({
		id: Schema.Number,
		in_reply_to_id: Schema.optionalKey(Schema.NullOr(Schema.Number)),
		body: Schema.optionalKey(Schema.NullOr(Schema.String)),
		html_url: Schema.String,
		path: Schema.optionalKey(Schema.String),
		line: Schema.optionalKey(Schema.NullOr(Schema.Number)),
		user: Schema.NullOr(CommentUser),
		author_association: Schema.optionalKey(Schema.String),
	}),
	repository: Schema.Struct({ id: Schema.Number, full_name: Schema.String }),
	installation: Schema.Struct({ id: Schema.Number }),
})

const decodeIssueComment = Schema.decodeUnknownEffect(IssueCommentPayload)
const decodeReviewComment = Schema.decodeUnknownEffect(ReviewCommentPayload)
const decodePullRequest = Schema.decodeUnknownEffect(PullRequestPayload)

export const makePullWebhooks = (reviewerMention: string, appBotLogin: string | undefined) => {
	// Actions that can change what a PR link means. `assigned`, `labeled`,
	// `review_requested` and the rest of GitHub's long tail carry nothing this
	// feature reads, and mapping them would enqueue a job per label click.
	//
	// The guard narrows rather than asserts, so the job's `action` union is
	// proved here instead of cast at the call site — GitHub sends `action` as
	// an open string and a new value must skip, not slip through mistyped.
	const PULL_REQUEST_ACTIONS = [
		"opened",
		"edited",
		"reopened",
		"closed",
		"synchronize",
		"ready_for_review",
	] as const
	type PullRequestAction = (typeof PULL_REQUEST_ACTIONS)[number]
	const isPullRequestAction = (action: string): action is PullRequestAction =>
		Arr.some(PULL_REQUEST_ACTIONS, (candidate) => candidate === action)

	const mapPullRequest = (raw: unknown) =>
		Effect.gen(function* () {
			const payload = yield* parsePayload("pull_request", decodePullRequest(raw))
			const externalInstallationId = String(payload.installation.id)
			const externalRepoId = String(payload.repository.id)
			yield* Effect.annotateCurrentSpan({
				"vcs.provider.installation_id": externalInstallationId,
				"vcs.repository.external_id": externalRepoId,
				"vcs.pull_request.number": payload.number,
				"vcs.pull_request.action": payload.action,
			})
			if (!isPullRequestAction(payload.action)) {
				yield* Effect.annotateCurrentSpan({
					"vcs.webhook.outcome": "skipped",
					"vcs.webhook.skip_reason": "unhandled_pull_request_action",
				})
				return []
			}
			const pr = payload.pull_request
			const merged = pr.merged ?? false
			// A malformed SHA is dropped, not rejected: the issue-link job does not
			// need it, and the review trigger treats its absence as "nothing to review".
			const headSha = decodeGitShaOption(pr.head?.sha)
			const baseSha = decodeGitShaOption(pr.base?.sha)
			const mergedAtMs = pr.merged_at ? finiteOrNull(timestampMs(pr.merged_at)) : null
			const updatedAtMs = pr.updated_at ? finiteOrNull(timestampMs(pr.updated_at)) : null
			yield* Effect.annotateCurrentSpan({
				"vcs.webhook.outcome": "handled",
				"vcs.pull_request.merged": merged,
			})
			const job: VcsSyncJob = {
				kind: "pull-request-event",
				provider: PROVIDER,
				externalInstallationId,
				externalRepoId,
				repoFullName: payload.repository.full_name,
				number: payload.number,
				action: payload.action,
				url: pr.html_url,
				title:
					pr.title === undefined || pr.title === null
						? null
						: capQueueText(pr.title, PULL_TITLE_MAX_BYTES),
				body:
					pr.body === undefined || pr.body === null
						? null
						: capPullBody(pr.body, PULL_BODY_MAX_BYTES),
				authorLogin: pr.user?.login ?? null,
				...Option.match(Option.fromUndefinedOr(pr.author_association), {
					onNone: () => undefined,
					onSome: (author_association) => ({ authorAssociation: author_association }),
				}),
				merged,
				mergeCommitSha: pr.merge_commit_sha ?? null,
				mergedAtMs,
				...(updatedAtMs === null ? undefined : { updatedAtMs }),
				...(pr.state === "open" || pr.state === "closed" ? { prState: pr.state } : undefined),
				...Option.match(headSha, {
					onNone: () => undefined,
					onSome: (headSha) => ({ headSha }),
				}),
				...Option.match(baseSha, {
					onNone: () => undefined,
					onSome: (baseSha) => ({ baseSha }),
				}),
				...Option.match(Option.fromUndefinedOr(pr.head?.ref), {
					onNone: () => undefined,
					onSome: (ref) => ({ headRef: ref }),
				}),
				...Option.match(Option.fromUndefinedOr(pr.base?.ref), {
					onNone: () => undefined,
					onSome: (ref) => ({ baseRef: ref }),
				}),
				...(pr.draft === undefined || pr.draft === null ? undefined : { draft: pr.draft }),
				...(payload.action === "edited"
					? { baseChanged: payload.changes?.base !== undefined }
					: undefined),
				...Option.match(Option.fromUndefinedOr(pr.head), {
					onNone: () => undefined,
					onSome: (head) => ({ headRepoFullName: head.repo?.full_name ?? null }),
				}),
			}
			return [job]
		})

	// A comment becomes a job only when it is new, on a pull request, written by a person, and
	// either mentions the reviewer or replies in a review thread; everything else is filtered here so the queue never carries it.
	const commentSkip = (reason: string) =>
		Effect.annotateCurrentSpan({
			"vcs.webhook.outcome": "skipped",
			"vcs.webhook.skip_reason": reason,
		}).pipe(Effect.as<ReadonlyArray<VcsSyncJob>>([]))

	/**
	 * A person ticked a box on one of our review comments. Only the App's own comments count,
	 * only a person's edit, and only an edit that changed a tagged "Before merge" box: GitHub
	 * also sends `edited` for every re-render the App does itself.
	 */
	const mapChecklistEdit = (payload: typeof IssueCommentPayload.Type) =>
		Effect.gen(function* () {
			const author = payload.comment.user
			const ours =
				author !== null &&
				author.type === "Bot" &&
				(appBotLogin === undefined || author.login === appBotLogin) &&
				Str.startsWith(PR_REVIEW_COMMENT_MARKER_PREFIX)(payload.comment.body ?? "")
			if (!ours || payload.issue.pull_request === undefined || payload.issue.pull_request === null)
				return yield* commentSkip("edit_not_review_comment")
			const editor = payload.sender
			if (editor === undefined || editor.type === "Bot") return yield* commentSkip("comment_by_bot")
			const before = payload.changes?.body?.from
			const ticks = before === undefined ? [] : mergeStepTickChanges(before, payload.comment.body ?? "")
			if (ticks.length === 0) return yield* commentSkip("checklist_unchanged")
			yield* Effect.annotateCurrentSpan({
				"vcs.webhook.outcome": "handled",
				"vcs.pull_request.number": payload.issue.number,
			})
			const job: VcsSyncJob = {
				kind: "pull-request-checklist",
				provider: PROVIDER,
				externalInstallationId: String(payload.installation.id),
				externalRepoId: String(payload.repository.id),
				repoFullName: payload.repository.full_name,
				number: payload.issue.number,
				commentId: String(payload.comment.id),
				editorLogin: editor.login,
				ticks,
			}
			return [job]
		})

	const mapIssueComment = (raw: unknown) =>
		Effect.gen(function* () {
			const payload = yield* parsePayload("issue_comment", decodeIssueComment(raw))
			const body = payload.comment.body ?? ""
			if (payload.action === "edited") return yield* mapChecklistEdit(payload)
			if (payload.action !== "created") return yield* commentSkip("comment_action")
			if (payload.issue.pull_request === undefined || payload.issue.pull_request === null)
				return yield* commentSkip("issue_comment_not_pull_request")
			if (payload.comment.user === null || payload.comment.user.type === "Bot")
				return yield* commentSkip("comment_by_bot")
			if (!mentionsReviewer(body, reviewerMention)) return yield* commentSkip("comment_no_mention")
			yield* Effect.annotateCurrentSpan({
				"vcs.webhook.outcome": "handled",
				"vcs.pull_request.number": payload.issue.number,
			})
			const job: VcsSyncJob = {
				kind: "pull-request-comment",
				provider: PROVIDER,
				externalInstallationId: String(payload.installation.id),
				externalRepoId: String(payload.repository.id),
				repoFullName: payload.repository.full_name,
				number: payload.issue.number,
				commentId: String(payload.comment.id),
				surface: "conversation",
				authorLogin: payload.comment.user.login,
				authorAssociation: payload.comment.author_association ?? "NONE",
				body: capQueueText(body, PULL_BODY_MAX_BYTES),
				command: parseReplyCommand(body, reviewerMention).command,
				url: payload.comment.html_url,
			}
			return [job]
		})

	const mapReviewComment = (raw: unknown) =>
		Effect.gen(function* () {
			const payload = yield* parsePayload("pull_request_review_comment", decodeReviewComment(raw))
			const body = payload.comment.body ?? ""
			if (payload.action !== "created") return yield* commentSkip("comment_action")
			if (payload.comment.user === null || payload.comment.user.type === "Bot")
				return yield* commentSkip("comment_by_bot")
			const mentioned = mentionsReviewer(body, reviewerMention)
			const rootId = payload.comment.in_reply_to_id
			if (!mentioned && (rootId === undefined || rootId === null))
				return yield* commentSkip("comment_no_mention")
			yield* Effect.annotateCurrentSpan({
				"vcs.webhook.outcome": "handled",
				"vcs.pull_request.number": payload.pull_request.number,
			})
			const job: VcsSyncJob = {
				kind: "pull-request-comment",
				provider: PROVIDER,
				externalInstallationId: String(payload.installation.id),
				externalRepoId: String(payload.repository.id),
				repoFullName: payload.repository.full_name,
				number: payload.pull_request.number,
				commentId: String(payload.comment.id),
				surface: "review_thread",
				threadRootId: String(rootId ?? payload.comment.id),
				authorLogin: payload.comment.user.login,
				authorAssociation: payload.comment.author_association ?? "NONE",
				body: capQueueText(body, PULL_BODY_MAX_BYTES),
				command: parseReplyCommand(body, reviewerMention).command,
				...(mentioned ? undefined : { plainReply: true }),
				url: payload.comment.html_url,
				...Option.match(Option.fromUndefinedOr(payload.comment.path), {
					onNone: () => undefined,
					onSome: (path) => ({ path }),
				}),
				...(payload.comment.line === undefined || payload.comment.line === null
					? undefined
					: { line: payload.comment.line }),
			}
			return [job]
		})

	return { mapPullRequest, mapIssueComment, mapReviewComment }
}

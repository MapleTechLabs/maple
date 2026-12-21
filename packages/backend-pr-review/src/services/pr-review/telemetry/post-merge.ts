/**
 * The look at production after a reviewed pull request ships: which deploy carried it, how the
 * operations it touched behaved the hour before and after, and whether the errors in its files
 * stopped. Pure; the tick service reads the warehouse and posts the result.
 */
import {
	openContractBreaks,
	type PrReviewPostMerge,
	PrReviewPostMergeOperation,
	type PrReviewTelemetry,
} from "@maple/domain/http"
import { Number as Num, DateTime, Duration, Option, Array as Arr, String as Str } from "effect"
import { formatCount } from "./analyze"
import { escapeCell } from "./render"
import { sanitizePrInline } from "../sanitize-markdown"

/** The two windows compared around the deploy. */
export const POST_MERGE_WINDOW = Duration.minutes(60)
/** How long after the merge a deploy is waited for before the look is given up. */
export const POST_MERGE_GIVE_UP = Duration.hours(48)
/** How long after the merge the first look happens; most pipelines deploy within it. */
export const POST_MERGE_FIRST_LOOK = Duration.minutes(15)
/** How often a row with no deploy yet is looked at again. */
export const POST_MERGE_RETRY = Duration.minutes(30)
/** How long the merge commit's own version is waited for before a later version stands in. */
export const POST_MERGE_EXACT_WAIT = Duration.hours(2)

/** Below this many calls in the hour after, a change in rate is noise. */
const MIN_CALLS = 20
const ERROR_RATE_JUMP = 0.02
const P95_RATIO = 1.5
const P95_MIN_DELTA_MS = 100
/** The operations compared: the busiest the review saw. */
export const MAX_COMPARED_OPERATIONS = 10

/** One version of a service, as the warehouse first saw it report. */
export interface Deployment {
	readonly service: string
	readonly environment: string
	readonly commitSha: string
	readonly firstSeen: DateTime.Utc
}

/** One operation's traffic in one window. */
export interface WindowStats {
	readonly service: string
	readonly spanName: string
	readonly count: number
	readonly errorCount: number
	readonly p95Ms: number
}

export const elapsed = (since: DateTime.Utc, at: DateTime.Utc, duration: Duration.Duration): boolean =>
	DateTime.isGreaterThanOrEqualTo(at, DateTime.addDuration(since, duration))

/**
 * The deploy that shipped the merge: the version whose commit is the merge commit. When that commit
 * has not reported within {@link POST_MERGE_EXACT_WAIT} (a pipeline that deploys a later commit),
 * the first version reported after the merge stands in, skipping any whose commit is known to be
 * older than the merge, since that one cannot carry it. `exactOnly` waits for the merge commit
 * alone, for a look that has no touched service to narrow the versions by.
 */
export const pickDeploy = (input: {
	readonly versions: ReadonlyArray<Deployment>
	readonly mergeCommitSha: string | null
	readonly mergedAt: DateTime.Utc
	readonly now: DateTime.Utc
	/** Commit times by lower-cased SHA, where the repository's commits are known. */
	readonly commitTimes: ReadonlyMap<string, DateTime.Utc>
	readonly exactOnly: boolean
}): { readonly deploy: Deployment; readonly exact: boolean } | undefined => {
	const merge = input.mergeCommitSha == null ? undefined : Str.toLowerCase(input.mergeCommitSha)
	// A version first seen before the merge is a revert or an earlier landing, not this one.
	const afterMerge = Arr.filter(input.versions, (version) =>
		DateTime.isGreaterThanOrEqualTo(version.firstSeen, input.mergedAt),
	)
	const exact = Arr.findFirst(afterMerge, (version) => Str.toLowerCase(version.commitSha) === merge)
	if (Option.isSome(exact)) return { deploy: exact.value, exact: true }
	if (input.exactOnly || !elapsed(input.mergedAt, input.now, POST_MERGE_EXACT_WAIT)) return undefined
	const first = Arr.filter(afterMerge, (version) => {
		const committed = input.commitTimes.get(Str.toLowerCase(version.commitSha))
		return committed === undefined || DateTime.isGreaterThanOrEqualTo(committed, input.mergedAt)
	}).sort((a, b) => DateTime.Order(a.firstSeen, b.firstSeen))[0]
	return Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(first), (first) => ({ deploy: first, exact: false })),
	)
}

const rate = (stats: WindowStats | undefined) =>
	stats === undefined || stats.count === 0 ? 0 : Num.divideUnsafe(stats.errorCount, stats.count)

/** Whether the hour after is worse than the hour before, by error rate or by latency. */
export const operationRegressed = (
	before: WindowStats | undefined,
	after: WindowStats | undefined,
): boolean => {
	if (after === undefined || after.count < MIN_CALLS) return false
	const errorsWorse =
		Num.subtract(rate(after), rate(before)) >= ERROR_RATE_JUMP &&
		rate(after) >= Num.multiply(2, rate(before))
	const slower =
		before !== undefined &&
		before.count >= MIN_CALLS &&
		after.p95Ms >= Num.multiply(P95_RATIO, before.p95Ms) &&
		Num.subtract(after.p95Ms, before.p95Ms) >= P95_MIN_DELTA_MS
	return errorsWorse || slower
}

const key = (service: string, spanName: string) => `${service}\u0000${spanName}`

/** The operations the review weighed, busiest first, with the windows around the deploy. */
export const compareOperations = (
	telemetry: PrReviewTelemetry,
	before: ReadonlyArray<WindowStats>,
	after: ReadonlyArray<WindowStats>,
): ReadonlyArray<PrReviewPostMergeOperation> => {
	const beforeBy = new Map(Arr.map(before, (row) => [key(row.service, row.spanName), row] as const))
	const afterBy = new Map(Arr.map(after, (row) => [key(row.service, row.spanName), row] as const))
	const hours = Duration.toHours(POST_MERGE_WINDOW)
	return Arr.map(comparedOperations(telemetry), (operation) => {
		const was = beforeBy.get(key(operation.service, operation.spanName))
		const now = afterBy.get(key(operation.service, operation.spanName))
		return new PrReviewPostMergeOperation({
			service: operation.service,
			spanName: operation.spanName,
			before: {
				perHour: Num.round(Num.divideUnsafe(was?.count ?? 0, hours), 0),
				errorRate: rate(was),
				p95Ms: Num.round(was?.p95Ms ?? 0, 0),
			},
			after: {
				perHour: Num.round(Num.divideUnsafe(now?.count ?? 0, hours), 0),
				errorRate: rate(now),
				p95Ms: Num.round(now?.p95Ms ?? 0, 0),
			},
			regressed: operationRegressed(was, now),
		})
	})
}

/** The operations worth comparing: every one the changed files named, busiest first. */
export const comparedOperations = (telemetry: PrReviewTelemetry) => {
	const seen = new Map<
		string,
		{ readonly service: string; readonly spanName: string; readonly perDay: number }
	>()
	for (const file of telemetry.hotFiles) {
		for (const operation of file.operations) {
			const id = key(operation.service, operation.spanName)
			if (!seen.has(id)) seen.set(id, operation)
		}
	}
	return [...seen.values()]
		.sort((a, b) => Num.subtract(b.perDay, a.perDay))
		.slice(0, MAX_COMPARED_OPERATIONS)
}

/** Services worth a deploy lookup: the ones the changed files' operations and errors live in. */
export const postMergeServices = (telemetry: PrReviewTelemetry): ReadonlyArray<string> => [
	...new Set([...telemetry.services, ...Arr.map(telemetry.linkedIssues, (issue) => issue.service)]),
]

/** Attribute names a contract break said alerts read, that no longer arrive after the deploy. */
export const missingAfterDeploy = (
	telemetry: PrReviewTelemetry,
	arrivingAfter: ReadonlySet<string>,
): ReadonlyArray<string> =>
	Arr.map(
		Arr.filter(
			openContractBreaks(telemetry),
			(item) => item.kind === "attribute" && !arrivingAfter.has(item.name),
		),
		(item) => item.name,
	)

export const postMergeMarker = (reviewId: string) => `<!-- maple-pr-post-merge ${reviewId} -->`

const pct = (value: number) => `${Num.multiply(value, 100).toFixed(1)}%`

/**
 * The follow-up comment. On a public repository it names no service, span or error (anyone with
 * the org's ingest key writes those, and the comment is world-readable): counts only.
 */
export const renderPostMergeComment = (
	reviewId: string,
	postMerge: PrReviewPostMerge,
	repository: { readonly isPrivate: boolean; readonly htmlUrl?: string | undefined },
): string => {
	const inline = (value: string) => sanitizePrInline(value, { repositoryUrl: repository.htmlUrl })
	// Identifiers render literally in one code span: backticks cannot break out, newlines and
	// control characters cannot break markdown structure, and domain-shaped names survive intact.
	const code = (value: string) =>
		`\`${Str.replace(/\p{Cc}+/gu, "")(Str.replace(/[\r\n\t]+/g, " ")(Str.replace(/`/g, "'")(value)))}\``
	const { deploy } = postMerge
	const withText = repository.isPrivate
	const when = Str.replace("T", " ")(Str.slice(0, 16)(DateTime.formatIso(deploy.firstSeen)))
	const service = code(deploy.service)
	const environment = deploy.environment ? inline(deploy.environment) : ""
	const lines = [
		postMergeMarker(reviewId),
		"## Maple: after this shipped",
		"",
		postMerge.verdict === "clean"
			? "✅ **Shipped clean.** Nothing this change touches got worse in the hour after it deployed."
			: "⚠️ **Something changed after this shipped.** Details below.",
		"",
		`Deployed${withText ? ` to ${service}${environment ? ` (${environment})` : ""}` : ""} at ${when} UTC as ${code(Str.slice(0, 7)(deploy.commitSha))}${deploy.exact ? "" : ", the first version after the merge (the merge commit itself never reported)"}. Compared the ${postMerge.windowMinutes} minutes before and after.`,
		"",
	]
	if (postMerge.missing.length > 0) {
		lines.push(
			"**Stopped arriving** (alerts read these):",
			...Arr.map(postMerge.missing, (name) => `- ${code(name)}`),
			"",
		)
	}
	if (!withText) {
		const regressed = Arr.filter(postMerge.operations, (operation) => operation.regressed).length
		const still = Arr.filter(postMerge.linkedIssues, (issue) => issue.afterPerHour > 0).length
		lines.push(
			...Arr.filter(
				[
					postMerge.newIssues.length > 0
						? `- ${postMerge.newIssues.length} new error issues since the deploy`
						: "",
					postMerge.linkedIssues.length > 0
						? `- ${postMerge.linkedIssues.length} error issues in the changed files, ${still} still occurring`
						: "",
					postMerge.operations.length > 0
						? `- ${postMerge.operations.length} operations compared, ${regressed} regressed`
						: "",
				],
				Str.isNonEmpty,
			),
			"",
			"<sub>Details are in Maple. A public repository's comment names no service, operation or error.</sub>",
		)
		return Arr.join(lines, "\n")
	}
	if (postMerge.newIssues.length > 0) {
		lines.push(
			"**New errors since the deploy:**",
			...Arr.map(
				postMerge.newIssues,
				(issue) =>
					`- ${inline(issue.title)} (${inline(issue.service)}, ${formatCount(issue.afterPerHour)}/h)`,
			),
			"",
		)
	}
	if (postMerge.linkedIssues.length > 0) {
		lines.push(
			"**Errors in the changed files:**",
			...Arr.map(postMerge.linkedIssues, (issue) => {
				const stopped = issue.beforePerHour > 0 && issue.afterPerHour === 0
				return `- ${stopped ? "✅" : issue.afterPerHour > 0 ? "🔁" : "➖"} ${inline(issue.title)}: ${formatCount(issue.beforePerHour)}/h → ${formatCount(issue.afterPerHour)}/h${stopped ? ", stopped" : issue.afterPerHour > 0 ? ", still occurring" : ""}`
			}),
			"",
		)
	}
	if (postMerge.operations.length > 0) {
		lines.push(
			"| Operation | Calls/h | Errors | p95 |",
			"| --- | ---: | ---: | ---: |",
			...Arr.map(
				postMerge.operations,
				(operation) =>
					`| ${operation.regressed ? "⚠️ " : ""}${escapeCell(code(operation.spanName))} | ${formatCount(operation.before.perHour)} → ${formatCount(operation.after.perHour)} | ${pct(operation.before.errorRate)} → ${pct(operation.after.errorRate)} | ${operation.before.p95Ms} → ${operation.after.p95Ms} ms |`,
			),
			"",
		)
	}
	lines.push("<sub>Maple looks once, an hour after the first deploy that carries the merge.</sub>")
	return Arr.join(lines, "\n")
}

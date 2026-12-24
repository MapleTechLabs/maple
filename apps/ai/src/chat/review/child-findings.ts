/**
 * What the `review_files` children reported, and whether the parent's review accounts for it.
 *
 * A child's warning is a peer's finding: the parent may refute it, but not drop it unsaid. The
 * parent files each one or names it in `childDismissals` with why it does not hold.
 */
import {
	normalizePrReviewFinding,
	type PrReviewChildDismissal,
	type PrReviewFinding,
	type PrReviewFindingSubmission,
} from "@maple/domain/http"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"

export interface ChildFindings {
	/** One child's answer, as the parent received it. */
	readonly observe: (answer: string) => void
	readonly all: () => ReadonlyArray<PrReviewFindingSubmission>
}

export const makeChildFindings = (initial: ReadonlyArray<PrReviewFindingSubmission> = []): ChildFindings => {
	const found: Array<PrReviewFindingSubmission> = [...initial]
	return {
		// A restarted review's children report again what the dead attempt's did: kept once.
		observe: (answer) => {
			Arr.forEach(parseChildFindings(answer), (child) => {
				if (!Arr.some(found, (seen) => sameChildFinding(seen, child))) found.push(child)
			})
		},
		all: () => found,
	}
}

/** Repo-relative, so `./src/a.ts`, `/src/a.ts` and `src/a.ts` compare equal. */
const canonicalPath = (path: string) => Str.replace(/^(\.\/|\/)+/, "")(Str.trim(path))

/** `path:line` or `path:line-line` once a list bullet and backticks are gone; a path never holds whitespace. */
const ANCHOR = /^(\S+?):(\d+)(?:-\d+)?$/

/** The severity the review would post: anything but a note or a critical is a warning. */
const severityOf = (raw: string): "critical" | "warn" | "info" => {
	const word = Str.replace(/[^a-z]/g, "")(Str.toLowerCase(raw))
	return Str.startsWith("crit")(word) ? "critical" : word === "info" || word === "note" ? "info" : "warn"
}

/**
 * A child's answer as findings: one `path:line | severity | category | title | why | fix | check`
 * line each, as `PR_REVIEW_WORKER_PROMPT` asks. Lines in any other shape are skipped.
 */
export const parseChildFindings = (answer: string): ReadonlyArray<PrReviewFindingSubmission> =>
	Arr.flatMap(Str.split("\n")(answer), (line) => {
		const parts = Arr.map(Str.split("|")(line), (part) => Str.trim(part))
		const anchor = ANCHOR.exec(Str.replaceAll("`", "")(Str.replace(/^[-*]\s+/, "")(parts[0] ?? "")))
		const [, severity, category, title, why, fix, check] = parts
		const path = anchor?.[1]
		if (
			path === undefined ||
			severity === undefined ||
			category === undefined ||
			title === undefined ||
			why === undefined ||
			fix === undefined
		)
			return []
		return [
			{
				path: canonicalPath(path),
				line: Number(anchor?.[2]),
				severity: severityOf(severity),
				category: Str.toLowerCase(category),
				title: title,
				body: why,
				...(fix ? { suggestion: fix } : undefined),
				...(check && check !== "-" ? { checkId: check } : undefined),
				// The child cites a credential's assigning code in `why`; the service checks it.
				...(check !== undefined && Str.toUpperCase(check) === "PII-01" ? { source: why } : undefined),
			},
		]
	})

/**
 * A child's answer with each finding on a line of its own, or none when it never answered: neither a
 * finding nor a closing `NO FINDINGS`. The engine joins the text of every turn, so a finding can
 * follow the narration of an earlier one with no break ("…the changed files.src/a.ts:3 | warn | …"),
 * which {@link parseChildFindings} would skip. `paths` are the group's files.
 */
export const childAnswer = (output: string, paths: ReadonlyArray<string>): Option.Option<string> => {
	const files = Arr.map(paths, canonicalPath)
	const answer = Arr.join(
		Arr.map(Str.split("\n")(output), (line) => ungluedFinding(line, files)),
		"\n",
	)
	return /NO FINDINGS\W*$/i.test(answer) || parseChildFindings(answer).length > 0
		? Option.some(answer)
		: Option.none()
}

/** The line, broken before the group file its first cell ends on when narration runs into it. */
const ungluedFinding = (line: string, files: ReadonlyArray<string>): string => {
	const cell = Str.split("|")(line)[0] ?? ""
	const anchor = /:\d+(?:-\d+)?`?\s*$/.exec(cell)
	if (anchor === null) return line
	const before = Str.slice(0, anchor.index)(cell)
	const starts = Arr.flatMap(files, (file) =>
		Str.endsWith(file)(before) ? [Num.subtract(before.length, file.length)] : [],
	)
	// The longest file wins; a word character or a slash before it means it is the tail of another path.
	const start = Arr.reduce(starts, before.length, (a, b) => Num.ReducerMin.combine(a, b))
	return start === 0 || start === before.length || /[\w/-]$/.test(Str.slice(0, start)(before))
		? line
		: `${Str.slice(0, start)(line)}\n${Str.slice(start)(line)}`
}

/** How far apart two models may anchor the same issue. */
const LINE_SLACK = 5

const near = (a: { path: string; line: number }, b: { path?: string | null; line?: unknown }) =>
	typeof b.path === "string" &&
	canonicalPath(a.path) === canonicalPath(b.path) &&
	typeof b.line === "number" &&
	Math.abs(Num.subtract(a.line, b.line)) <= LINE_SLACK

const sameChildFinding = (a: PrReviewFindingSubmission, b: PrReviewFindingSubmission) =>
	typeof a.line === "number" &&
	near({ path: a.path ?? "", line: a.line }, b) &&
	Str.toLowerCase(a.title ?? "") === Str.toLowerCase(b.title ?? "")

/** The children's warnings and criticals the review neither files nor dismisses. */
export const unaccountedChildFindings = (
	children: ReadonlyArray<PrReviewFindingSubmission>,
	filed: ReadonlyArray<PrReviewFinding>,
	dismissed: ReadonlyArray<PrReviewChildDismissal>,
): ReadonlyArray<PrReviewFindingSubmission> => {
	// One filed finding or dismissal accounts for one child warning, so two nearby ones need two. A
	// note does not: downgrading a child's warning is a dismissal, said with its reason.
	const claimed = new Set<PrReviewFinding | PrReviewChildDismissal>()
	const accounts = [...Arr.filter(filed, (finding) => finding.severity !== "info"), ...dismissed]
	return Arr.filter(children, (child) => {
		if (child.severity === "info") return false
		const match = Arr.findFirst(accounts, (entry) => !claimed.has(entry) && near(entry, child))
		if (Option.isSome(match)) claimed.add(match.value)
		return Option.isNone(match)
	})
}

/**
 * Child warnings as findings the review can post. An observability one without an audit id is not
 * postable as observability; it is still a defect, so it is filed as correctness.
 */
export const childFindingsToFile = (
	unaccounted: ReadonlyArray<PrReviewFindingSubmission>,
): ReadonlyArray<PrReviewFinding> =>
	Arr.flatMap(unaccounted, (raw) => {
		const finding =
			normalizePrReviewFinding(raw) ??
			normalizePrReviewFinding({ ...raw, category: "correctness", checkId: null })
		return finding === undefined ? [] : [finding]
	})

/**
 * What a pass that ended without a report files as its partial: the findings it saved, then its
 * children's warnings none of those account for.
 */
export const closeOutFindings = (
	saved: ReadonlyArray<PrReviewFinding>,
	children: ReadonlyArray<PrReviewFindingSubmission>,
): ReadonlyArray<PrReviewFinding> => [
	...saved,
	...childFindingsToFile(unaccountedChildFindings(children, saved, [])),
]

/** The one-time refusal `submit_review` answers with while a child's warning is unaccounted for. */
export const childFindingsRefusal = (unaccounted: ReadonlyArray<PrReviewFindingSubmission>): string =>
	Arr.join(
		[
			`Your child reviewers reported ${unaccounted.length === 1 ? "a finding" : `${unaccounted.length} findings`} this review neither files nor dismisses:`,
			...Arr.map(
				unaccounted,
				(finding) => `- ${finding.path}:${finding.line} (${finding.severity}) ${finding.title}`,
			),
			"File each one that holds, or list it in childDismissals with its path, line and the reason it does not hold, " +
				"then call submit_review again. Any still unaccounted for on that call is filed as the child reported it.",
		],
		"\n",
	)

/**
 * What the `review_files` children reported, and whether the parent's review accounts for it.
 *
 * A child's warning is a peer's finding: the parent may refute it, but not drop it unsaid. The
 * parent files each one or names it in `childDismissals` with why it does not hold. A bug hunt's
 * finding (`./bug-hunt`) needs no filing: it is posted as written unless dismissed.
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
	/** What one bug hunter reported. */
	readonly addHunted: (findings: ReadonlyArray<PrReviewFindingSubmission>) => void
	readonly hunted: () => ReadonlyArray<PrReviewFindingSubmission>
	/** Replaces what was hunted with what held once it was checked. */
	readonly settleHunted: (findings: ReadonlyArray<PrReviewFindingSubmission>) => void
}

export const makeChildFindings = (
	initial: ReadonlyArray<PrReviewFindingSubmission> = [],
	initialHunted: ReadonlyArray<PrReviewFindingSubmission> = [],
): ChildFindings => {
	const found: Array<PrReviewFindingSubmission> = [...initial]
	let hunted: Array<PrReviewFindingSubmission> = [...initialHunted]
	// A restarted review's children report again what the dead attempt's did: kept once.
	const keepNew = (
		kept: Array<PrReviewFindingSubmission>,
		reported: ReadonlyArray<PrReviewFindingSubmission>,
	) =>
		Arr.forEach(reported, (child) => {
			if (!Arr.some(kept, (seen) => sameChildFinding(seen, child))) kept.push(child)
		})
	return {
		observe: (answer) => keepNew(found, parseChildFindings(answer)),
		all: () => found,
		addHunted: (findings) => keepNew(hunted, findings),
		hunted: () => hunted,
		settleHunted: (findings) => {
			hunted = [...findings]
		},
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
	const files = Arr.map(paths, (path) => Str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")(canonicalPath(path)))
	// A finding starts at `path:line | severity |`; without the severity the path is only cited, by
	// narration or by another finding's own cell. After a word character or a slash it is the tail of
	// another path, and of two group files the leftmost match is the one that contains the other.
	const start = new RegExp(
		`(?<![\\w/-])(?:${Arr.join(files, "|")}):\\d+(?:-\\d+)?\`?\\s*\\|\\s*(?:crit|warn|info|note)[a-z]*\\s*\\|`,
		"gi",
	)
	// Broken before every one, then the blank lines that leaves where one already began its line.
	const broken = Str.replace(start, "\n$&")(output)
	const answer = Str.trim(Str.replace(/\n{2,}/g, "\n")(broken))
	return /NO FINDINGS\W*$/i.test(answer) ||
		Option.isSome(Str.search(start)(answer)) ||
		parseChildFindings(answer).length > 0
		? Option.some(answer)
		: Option.none()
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

/** What a review was told of and what it did about it. */
export interface ReportedFindings {
	readonly hunted: ReadonlyArray<PrReviewFindingSubmission>
	readonly children: ReadonlyArray<PrReviewFindingSubmission>
	readonly filed: ReadonlyArray<PrReviewFinding>
	readonly dismissed: ReadonlyArray<PrReviewChildDismissal>
}

/**
 * The findings the review neither files nor dismisses: what its bug hunt reported, and its children's
 * warnings and criticals. One filed finding or dismissal accounts for one of them, across both.
 *
 * Filing a warning as a note does not account for it: a downgrade is a dismissal, said with its
 * reason. A hunted finding is held to more than a child's, because it is posted without the pass being
 * asked again: its notes are owed too, and a filed finding of another category is another defect.
 */
export const unaccountedFindings = (
	input: ReportedFindings,
): Pick<ReportedFindings, "hunted" | "children"> => {
	const claimed = new Set<PrReviewFinding | PrReviewChildDismissal>()
	const accounts = [...input.filed, ...input.dismissed]
	type Accounts = (
		entry: PrReviewFinding | PrReviewChildDismissal,
		reported: PrReviewFindingSubmission,
	) => boolean
	const forHunted: Accounts = (entry, reported) =>
		!("category" in entry) ||
		(entry.category === reported.category && (entry.severity !== "info" || reported.severity === "info"))
	const forChild: Accounts = (entry) => !("category" in entry) || entry.severity !== "info"
	const claim = (reported: PrReviewFindingSubmission, accountsFor: Accounts, exactly: boolean) => {
		const match = Arr.findFirst(
			accounts,
			(entry) =>
				!claimed.has(entry) &&
				near(entry, reported) &&
				accountsFor(entry, reported) &&
				(!exactly || entry.line === reported.line),
		)
		if (Option.isSome(match)) claimed.add(match.value)
		return Option.isSome(match)
	}
	const owed = Arr.filter(input.children, (child) => child.severity !== "info")
	// Exact lines first, so a neighbour does not take the entry written for another finding.
	const exact = new Set([
		...Arr.filter(input.hunted, (finding) => claim(finding, forHunted, true)),
		...Arr.filter(owed, (child) => claim(child, forChild, true)),
	])
	const hunted = Arr.filter(
		input.hunted,
		(finding) => !exact.has(finding) && !claim(finding, forHunted, false),
	)
	// A child can report again what an earlier attempt's hunt had, whatever became of that finding. One
	// for one, and never by a note: two defects on neighbouring lines stay two.
	const repeated = new Set<PrReviewFindingSubmission>()
	const repeats = (child: PrReviewFindingSubmission) => {
		const match = Arr.findFirst(
			input.hunted,
			(finding) =>
				!repeated.has(finding) &&
				finding.severity !== "info" &&
				finding.category === child.category &&
				typeof finding.line === "number" &&
				near({ path: finding.path ?? "", line: finding.line }, child),
		)
		if (Option.isSome(match)) repeated.add(match.value)
		return Option.isSome(match)
	}
	return {
		hunted,
		children: Arr.filter(
			owed,
			(child) => !exact.has(child) && !claim(child, forChild, false) && !repeats(child),
		),
	}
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
 * What a pass that ended without a report files as its partial: the findings it saved, then what its
 * bug hunt and its children reported that none of those account for.
 */
export const closeOutFindings = (
	saved: ReadonlyArray<PrReviewFinding>,
	children: ReadonlyArray<PrReviewFindingSubmission>,
	hunted: ReadonlyArray<PrReviewFindingSubmission> = [],
): ReadonlyArray<PrReviewFinding> => {
	const left = unaccountedFindings({ hunted, children, filed: saved, dismissed: [] })
	return [...saved, ...childFindingsToFile(left.hunted), ...childFindingsToFile(left.children)]
}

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

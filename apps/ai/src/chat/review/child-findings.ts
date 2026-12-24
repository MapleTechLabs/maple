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

/** The children's warnings and criticals the review neither files nor dismisses. */
export const unaccountedChildFindings = (
	children: ReadonlyArray<PrReviewFindingSubmission>,
	filed: ReadonlyArray<PrReviewFinding>,
	dismissed: ReadonlyArray<PrReviewChildDismissal>,
	/**
	 * A bug hunt's findings: notes are posted like warnings, where a child's note is the parent's to
	 * drop, and a filed finding of another category nearby is another defect.
	 */
	options: { readonly hunted?: boolean } = {},
): ReadonlyArray<PrReviewFindingSubmission> => {
	// One filed finding or dismissal accounts for one child warning, so two nearby ones need two. A
	// note does not: downgrading a child's warning is a dismissal, said with its reason.
	const claimed = new Set<PrReviewFinding | PrReviewChildDismissal>()
	const accounts = [
		...Arr.filter(filed, (finding) => finding.severity !== "info" || options.hunted === true),
		...dismissed,
	]
	const accountsFor = (entry: PrReviewFinding | PrReviewChildDismissal, child: PrReviewFindingSubmission) =>
		near(entry, child) &&
		(options.hunted !== true || !("category" in entry) || entry.category === child.category)
	const owed = Arr.filter(children, (child) => child.severity !== "info" || options.hunted === true)
	const claim = (child: PrReviewFindingSubmission, exactly: boolean) => {
		const match = Arr.findFirst(
			accounts,
			(entry) =>
				!claimed.has(entry) && accountsFor(entry, child) && (!exactly || entry.line === child.line),
		)
		if (Option.isSome(match)) claimed.add(match.value)
		return Option.isSome(match)
	}
	// Exact lines first, so a neighbour does not take the entry written for another finding.
	const exact = new Set(Arr.filter(owed, (child) => claim(child, true)))
	return Arr.filter(owed, (child) => !exact.has(child) && !claim(child, false))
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
	const kept = [
		...saved,
		...childFindingsToFile(unaccountedChildFindings(hunted, saved, [], { hunted: true })),
	]
	// A child may report again what an earlier attempt's hunt already had.
	return [...kept, ...childFindingsToFile(unaccountedChildFindings(children, kept, []))]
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

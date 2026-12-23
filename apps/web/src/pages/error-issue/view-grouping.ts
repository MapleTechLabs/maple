import type {
	ErrorIssueFingerprintGrouping,
	ErrorIssueGroupingResponse,
	ErrorIssueSimilarIssue,
	ErrorIssueSimilarResponse,
} from "@maple/domain/http"
import { frameFunction } from "@maple/domain/tinybird/grouping"
import { formatNumber } from "@maple/ui/lib/format"
import { Number as Num, Array as Arr, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { AppRoute, hrefOf } from "../../route"
import { WORKFLOW_LABEL } from "../../kit/issue-workflow"
import { GatedControl } from "../../kit/GatedControl"
import { windowSearchOf } from "./issue-data"
import { IssueMessage } from "./messages"
import type { IssueView } from "./view-context"
import { BodySection } from "./view-panels"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { RelativeTime } from "../../kit/RelativeTime"
import { Button } from "@maple/views/kit/Button"
import { CollapsibleView } from "@maple/views/kit/Collapsible"
import { Badge } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { DisclosureChevron } from "@maple/views/kit/DisclosureChevron"
import { Item, ItemContent, ItemDescription } from "@maple/views/kit/Item"
import { Panel } from "@maple/views/kit/Panel"
import { DividedList } from "@maple/views/kit/Rule"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"

// The Grouping tab: the fingerprints the issue owns, the rule that put each one here, and the
// open issues that look like it.

type H = Html.H<IssueMessage>
type Fingerprint = ErrorIssueFingerprintGrouping

/** What the tab's rows read: the Model's write state, the viewer, and whether the issue takes writes. */
type GroupingView = Readonly<{
	model: IssueView["model"]
	grants: IssueView["grants"]
	isRetired: boolean
	search: IssueView["search"]
}>

const SOURCE_LABEL = {
	primary: "Own",
	merge: "Merged",
	rekey: "Re-keyed",
	group: "Grouped",
} satisfies Record<Fingerprint["source"], string>

const SOURCE_HINT = {
	primary: "The fingerprint this issue opened with",
	merge: "Moved here when another issue was merged into this one",
	rekey: "A new fingerprint for the same error after Maple changed how it fingerprints",
	group: "Joined because its grouping key matches this issue's",
} satisfies Record<Fingerprint["source"], string>

/** The grouping rule in plain words. */
export const ruleLabel = (fingerprint: Fingerprint): string => {
	switch (fingerprint.rule) {
		case null:
			return "Not keyed yet"
		case "custom":
			return "maple.fingerprint key"
		case "span":
			return "Span with no exception"
		case "org-rule":
			return `Organization rule: ${fingerprint.orgRule ?? "unnamed"}`
		case "chunk-load":
			return "Chunk load failures"
		case "type-message":
			return "Same type and message"
		case "type-function": {
			const name = Arr.findFirst(fingerprint.frames, (frame) => frameFunction(frame) !== undefined)
			return name._tag === "Some"
				? `Same type, first function ${frameFunction(name.value) ?? ""}`
				: "Same type, first function"
		}
		case "frames":
			return "Generic type, keyed on frames"
		case "source-mapped":
			return "Same source-mapped frames"
		case "source-mapped-function":
			return "Same type, first source-mapped function"
	}
}

/** Enough of the hash to tell fingerprints apart; the full one is in the tooltip. */
const shortHash = (hash: string): string => (hash.length > 10 ? `${Str.slice(0, 10)(hash)}…` : hash)

const frameList = (h: H, frames: ReadonlyArray<string>, tone: "soft" | "subtle") =>
	h.ol
		.class("min-w-0 space-y-0.5 overflow-x-auto")
		.children(
			Arr.map(frames, (frame, index) =>
				h.li
					.key(`${index}`)
					.children(
						Typography(h, { size: "xs", mono: true, tone, className: "whitespace-pre" }).children(
							Str.trim(frame),
						),
					),
			),
		)

/** The server's message under the row whose split or merge failed. */
const writeError = (h: H, view: GroupingView, target: string): ReadonlyArray<View.Content<IssueMessage>> =>
	view.model.groupingError === null || view.model.groupingError.target !== target
		? []
		: [
				Typography(h, { size: "xs", tone: "destructive", as: "p" })
					.attr("role", "alert")
					.children(view.model.groupingError.message),
			]

/** A merged-away or archived issue takes no writes: its fingerprints answer to another issue. */
const isRetired = (view: GroupingView): boolean => view.isRetired

const Gated = (h: H, view: GroupingView, control: (isLocked: boolean) => View.Content<IssueMessage>) =>
	GatedControl(h, { grants: view.grants }, "error_issues:triage", control)

const splitOutButton = (h: H, view: GroupingView, fingerprint: Fingerprint) =>
	Gated(h, view, (isLocked) =>
		Button(
			h,
			{
				size: "sm",
				variant: "outline",
				className: "shrink-0",
				isDisabled:
					isLocked ||
					isRetired(view) ||
					(view.model.splittingHash !== null &&
						view.model.splittingHash !== fingerprint.fingerprintHash) ||
					view.model.mergingIssueId !== null,
				isLoading: view.model.splittingHash === fingerprint.fingerprintHash,
			},
			["Split out"],
		)
			.attr("title", "Open an issue of its own for this fingerprint. It is never grouped again.")
			.on("click", IssueMessage.ClickedSplitOut({ fingerprintHash: fingerprint.fingerprintHash })),
	)

const fingerprintRow = (h: H, view: GroupingView, fingerprint: Fingerprint) => {
	const hash = fingerprint.fingerprintHash
	const isSkippedOpen = view.model.openSkippedFrames.includes(hash)
	return VStack(h, { as: "li", gap: "2.5", className: "px-4 py-3" })
		.key(hash)
		.children(
			HStack(h, { gap: "3", justify: "between", align: "start" }).children(
				VStack(h, { gap: "1", className: "min-w-0" }).children(
					Typography(h, { size: "sm", weight: "medium" }).children(ruleLabel(fingerprint)),
					HStack(h, { gap: "2", wrap: true }).children(
						Typography(h, { size: "xs", mono: true, tone: "muted" })
							.attr("title", hash)
							.children(shortHash(hash)),
						Badge(h, { variant: "meta", size: "sm" })
							.attr("title", SOURCE_HINT[fingerprint.source])
							.children(SOURCE_LABEL[fingerprint.source]),
						fingerprint.pinned
							? [
									Badge(h, { variant: "tag" })
										.attr(
											"title",
											"Split out or unmerged by hand, so it is never grouped again",
										)
										.children("Pinned"),
								]
							: [],
					),
				),
				fingerprint.source === "group" ? [splitOutButton(h, view, fingerprint)] : [],
			),
			fingerprint.messageSignature === ""
				? []
				: [
						VStack(h, { gap: "1" }).children(
							Eyebrow(h, {}, ["Message"]),
							Typography(h, {
								size: "xs",
								mono: true,
								tone: "soft",
								className: "break-all",
							}).children(fingerprint.messageSignature),
						),
					],
			fingerprint.customKey === null
				? []
				: [
						VStack(h, { gap: "1" }).children(
							Eyebrow(h, {}, ["maple.fingerprint"]),
							Typography(h, {
								size: "xs",
								mono: true,
								tone: "soft",
								className: "break-all",
							}).children(fingerprint.customKey),
						),
					],
			fingerprint.frames.length === 0
				? []
				: [
						VStack(h, { gap: "1" }).children(
							Eyebrow(h, {}, [fingerprint.frames.length === 1 ? "Frame read" : "Frames read"]),
							frameList(h, fingerprint.frames, "soft"),
						),
					],
			fingerprint.skippedFrames.length === 0
				? []
				: [
						CollapsibleView(
							h,
							{
								isOpen: isSkippedOpen,
								onToggle: IssueMessage.ToggledSkippedFrames({ fingerprintHash: hash }),
								panelId: `skipped-frames-${hash}`,
								triggerClassName: `${hstackClass({ gap: "1" })} ${typographyClass({ size: "xs", tone: "muted", hoverTone: "foreground" })}`,
								panelClassName: "pt-1.5",
								trigger: [
									DisclosureChevron(h, { isOpen: isSkippedOpen, size: 12 }),
									`${fingerprint.skippedFrames.length} skipped as library or runtime frames`,
								],
							},
							[frameList(h, fingerprint.skippedFrames, "subtle")],
						),
					],
			writeError(h, view, hash),
		)
}

const fingerprintsBody = (h: H, view: GroupingView, response: ErrorIssueGroupingResponse) =>
	response.fingerprints.length === 0
		? EmptyMessage(h, { dashed: true }).children("This issue has no fingerprints to explain yet")
		: Panel(h, { className: "shrink-0 overflow-hidden" }).children(
				DividedList(h, { as: "ul", bordered: false }).children(
					Arr.map(response.fingerprints, (fingerprint) => fingerprintRow(h, view, fingerprint)),
				),
				response.truncated
					? [
							Typography(h, {
								size: "xs",
								tone: "muted",
								as: "p",
								className: "border-t border-border-subtle px-4 py-2",
							}).children(`Showing the first ${response.fingerprints.length} fingerprints.`),
						]
					: [],
			)

const similarityPercent = (similarity: number): string => `${Num.round(Num.multiply(similarity, 100), 0)}%`

const mergeButton = (h: H, view: GroupingView, similar: ErrorIssueSimilarIssue) =>
	Gated(h, view, (isLocked) =>
		Button(
			h,
			{
				size: "sm",
				variant: "outline",
				className: "shrink-0",
				isDisabled:
					isLocked ||
					isRetired(view) ||
					view.model.splittingHash !== null ||
					(view.model.mergingIssueId !== null && view.model.mergingIssueId !== similar.id),
				isLoading: view.model.mergingIssueId === similar.id,
			},
			["Merge into this issue"],
		).on("click", IssueMessage.ClickedMergeSimilar({ sourceIssueId: similar.id })),
	)

const similarRow = (
	h: H,
	view: GroupingView,
	similar: ErrorIssueSimilarIssue,
	clock: Readonly<{ nowMs: number; timeZone: string }>,
) =>
	Item(h, {
		tag: "li",
		variant: "flush",
		size: "lg",
		className: "flex-wrap items-start gap-y-2 sm:flex-nowrap",
	}).children(
		ItemContent(h).children(
			HStack(h, { gap: "2", wrap: true }).children(
				TextLink(h, {
					href: hrefOf(
						AppRoute.ErrorIssue({ issueId: similar.id, search: windowSearchOf(view.search) }),
					),
					tone: "inherit",
					className: "min-w-0",
				}).children(
					Typography(h, {
						size: "sm",
						weight: "medium",
						tone: "foreground",
						truncate: true,
					}).children(similar.errorLabel || similar.exceptionType || "Unlabelled error"),
				),
				Badge(h, { variant: "muted", size: "sm", mono: true })
					.attr("title", "Share of message words in common")
					.children(`${similarityPercent(similar.similarity)} similar`),
			),
			similar.exceptionMessage === ""
				? []
				: [
						ItemDescription(h, "line-clamp-2 break-all font-mono text-xs").children(
							similar.exceptionMessage,
						),
					],
			HStack(h, { gap: "1.5", wrap: true }).children(
				Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
					`${formatNumber(similar.occurrenceCount)} ${similar.occurrenceCount === 1 ? "occurrence" : "occurrences"}`,
				),
				Typography(h, { size: "xs", tone: "subtle" }).children("·"),
				Typography(h, { size: "xs", tone: "muted" }).children("last seen "),
				RelativeTime(h, {
					value: similar.lastSeenAt,
					nowMs: clock.nowMs,
					timeZone: clock.timeZone,
					className: typographyClass({ size: "xs", tone: "muted" }),
				}),
				Typography(h, { size: "xs", tone: "subtle" }).children("·"),
				Typography(h, { size: "xs", tone: "muted" }).children(WORKFLOW_LABEL[similar.workflowState]),
			),
			writeError(h, view, similar.id),
		),
		mergeButton(h, view, similar),
	)

const similarBody = (
	h: H,
	view: GroupingView,
	response: ErrorIssueSimilarResponse,
	clock: Readonly<{ nowMs: number; timeZone: string }>,
) =>
	response.issues.length === 0
		? EmptyMessage(h, { dashed: true }).children("No open issues look like this one")
		: Panel(h, { className: "shrink-0 overflow-hidden" }).children(
				DividedList(h, { as: "ul", bordered: false }).children(
					Arr.map(response.issues, (similar) => similarRow(h, view, similar, clock)),
				),
			)

const loadingRows = (h: H, label: string) =>
	SkeletonList(h, { rows: 3, rowClassName: "h-16", gap: "2", label })

type Read<A> = AsyncResult.AsyncResult<A, LoadFailure>

const ReadBody = <A>(
	read: Read<A>,
	cases: Readonly<{
		onLoading: () => View.Content<IssueMessage>
		onFailure: (failure: LoadFailure) => View.Content<IssueMessage>
		onData: (value: A) => View.Content<IssueMessage>
	}>,
) =>
	AsyncResult.matchWithError(read, {
		onInitial: cases.onLoading,
		onError: cases.onFailure,
		onDefect: (defect) => cases.onFailure(toLoadFailure(defect)),
		onSuccess: (result) => cases.onData(result.value),
	})

/** The Grouping tab's body: fingerprints, then similar issues, each with its own load state. */
export const GroupingTab = (h: H, issueView: IssueView, isRetiredIssue: boolean) => {
	const view: GroupingView = {
		model: issueView.model,
		grants: issueView.grants,
		isRetired: isRetiredIssue,
		search: issueView.search,
	}
	const clock = { nowMs: issueView.nowMs, timeZone: issueView.timeZone }
	const grouping = issueView.reads.grouping
	const fingerprintCount =
		AsyncResult.isSuccess(grouping) && grouping.value.fingerprints.length > 0
			? `${grouping.value.fingerprints.length} ${grouping.value.fingerprints.length === 1 ? "fingerprint" : "fingerprints"}`
			: undefined
	return VStack(h, { gap: "8" }).children(
		BodySection(h, { id: "grouping", title: "Fingerprints", count: fingerprintCount }, [
			Typography(h, { size: "sm", tone: "muted", as: "p", className: "-mt-1.5" }).children(
				"Each fingerprint is one throw site and message. The grouping key decides which of them are the same bug, and only ever merges them.",
			),
			ReadBody(grouping, {
				onLoading: () => loadingRows(h, "Loading fingerprints"),
				onFailure: (failure) =>
					ErrorState(h, {
						failure,
						title: "Couldn't load how this issue is grouped",
						variant: "row",
						onRetry: IssueMessage.ClickedRetryGrouping(),
					}),
				onData: (response) => fingerprintsBody(h, view, response),
			}),
		]),
		BodySection(h, { id: "similar", title: "Similar issues" }, [
			ReadBody(issueView.reads.similar, {
				onLoading: () => loadingRows(h, "Loading similar issues"),
				onFailure: (failure) =>
					ErrorState(h, {
						failure,
						title: "Couldn't load similar issues",
						variant: "row",
						onRetry: IssueMessage.ClickedRetrySimilar(),
					}),
				onData: (response) => similarBody(h, view, response, clock),
			}),
		]),
	)
}

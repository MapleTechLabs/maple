import type { ErrorIssueDocument, ErrorIssuePullRequestDocument } from "@maple/domain/http"
import { AlertRuleId } from "@maple/primitives"
import { Option, Schema, Array as Arr, String as Str } from "effect"
import { AppRoute, hrefOf } from "../../route"
import * as Policy from "@maple/domain/policy"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { docsUrl } from "../../kit/docs"
import { GatedControl } from "../../kit/GatedControl"
import { IssueMessage } from "./messages"
import type { IssueView } from "./view-context"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { SectionHeading } from "../../kit/SectionHeading"
import { AsyncResult } from "effect/reactivity"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Item, ItemContent, ItemDescription, ItemMedia } from "@maple/views/kit/Item"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { DividedList } from "@maple/views/kit/Rule"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<IssueMessage>

/** Open is work under way; merged is done. */
const PULL_REQUEST_STATE_TONE = {
	open: "done",
	merged: "done",
	closed: "neutral",
} as const satisfies Record<ErrorIssuePullRequestDocument["state"], string>

const SOURCE_HINT = {
	user: null,
	agent: "attached by an agent",
	auto: "found in the pull request description",
} satisfies Record<ErrorIssuePullRequestDocument["linkSource"], string | null>

const Gated = (h: H, state: PanelState, control: (isLocked: boolean) => View.Content<IssueMessage>) =>
	GatedControl(h, { grants: state.grants }, "error_issues:triage", control)

const detachButton = (h: H, pr: ErrorIssuePullRequestDocument, state: PanelState) =>
	Gated(h, state, (isLocked) =>
		IconButton(
			h,
			{
				size: "icon",
				label: `Detach ${pr.repoFullName}#${pr.number}`,
				className: isLocked
					? "size-7 shrink-0"
					: "size-7 shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
				isDisabled: isLocked || state.isBusy,
			},
			[Icon(h, "TrashIcon")],
		).on("click", IssueMessage.ClickedDetachPullRequest({ id: pr.id })),
	)

/** Attaching and detaching are triage: a viewer without it reads the linked pull requests. */
type PanelState = Readonly<{
	isBusy: boolean
	canTriage: boolean
	grants: ReadonlyArray<Policy.Permission>
}>

const pullRequestRow = (h: H, pr: ErrorIssuePullRequestDocument, state: PanelState) => {
	const hint = SOURCE_HINT[pr.linkSource]
	return Item(h, {
		tag: "li",
		variant: "flush",
		size: "lg",
		className: "group flex-nowrap items-start",
	}).children(
		ItemMedia(h, { variant: "icon", className: "text-muted-foreground" }).children(
			Icon(h, "GithubIcon", { className: "size-4" }),
		),
		ItemContent(h).children(
			HStack(h, { gap: "2", wrap: true }).children(
				TextLink(h, {
					href: pr.url,
					tone: "foreground",
					weight: "medium",
					size: "sm",
					className: "block truncate",
				})
					.attrs({ target: "_blank", rel: "noreferrer" })
					.children(pr.repoFullName, "#", String(pr.number)),
				Badge(h, {
					variant: "outline",
					className: "shrink-0",
					softTone: PULL_REQUEST_STATE_TONE[pr.state],
				}).children(Str.capitalize(pr.state)),
			),
			pr.title ? [ItemDescription(h, "line-clamp-1").children(pr.title)] : [],
			hint ? [ItemDescription(h, "text-foreground-subtle").children(hint)] : [],
		),
		detachButton(h, pr, state),
	)
}

export const PullRequestsPanel = (h: H, read: IssueView["reads"]["pullRequests"], state: PanelState) => {
	const list = (pullRequests: ReadonlyArray<ErrorIssuePullRequestDocument>) =>
		pullRequests.length === 0
			? h.div
					.class("space-y-2 px-4 py-3")
					.children(
						Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
							state.canTriage
								? "Attach the pull request that fixes this. When it merges, Maple watches for the error to come back and closes this issue if it doesn't."
								: "No pull request is attached. When the one that fixes this merges, Maple watches for the error to come back and closes this issue if it doesn't.",
						),
						DocsLink(h, docsUrl("github"), "GitHub integration docs"),
					)
			: DividedList(h, { as: "ul", bordered: false }).children(
					Arr.map(pullRequests, (pr) => pullRequestRow(h, pr, state)),
				)
	const failed = (failure: LoadFailure) =>
		h.div.class("px-4 py-3").children(
			ErrorState(h, {
				failure,
				title: "Couldn't load the pull requests",
				variant: "inline",
				onRetry: IssueMessage.ClickedRetryPullRequests(),
			}),
		)
	return Panel(h).children(
		PanelHeader(h, {
			title: "Pull requests",
			action: Gated(h, state, (isLocked) =>
				Button(
					h,
					{
						size: "sm",
						variant: "ghost",
						className: "gap-1 px-2",
						isDisabled: isLocked || state.isBusy,
					},
					[Icon(h, "PlusIcon"), "Attach"],
				).on("click", IssueMessage.ClickedAttach()),
			),
		}),
		AsyncResult.matchWithError(read, {
			onInitial: () => h.div.class("px-4 py-3").children(Skeleton(h, { className: "h-8 w-full" })),
			onError: failed,
			onDefect: (defect) => failed(toLoadFailure(defect)),
			onSuccess: ({ value }) => list(value.pullRequests),
		}),
	)
}

/** The awaiting-fix nudge: work is under way and nothing tells Maple which fix to watch. */
export const AttachNudge = (h: H) =>
	Panel(h, { className: "px-4 py-3" }).children(
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
			"No pull request attached. Maple can only confirm this error stopped if it knows which fix to watch.",
		),
		Button(
			h,
			{ size: "sm", variant: "outline", className: "mt-2 h-auto w-full whitespace-normal py-1.5" },
			["Attach the PR that fixes this"],
		).on("click", IssueMessage.ClickedAttach()),
	)

export const BodySection = (
	h: H,
	options: Readonly<{ id: string; title: string; count?: string | undefined }>,
	children: ReadonlyArray<View.Content<IssueMessage>>,
) =>
	VStack(h, { as: "section", className: "shrink-0 gap-3.5" })
		.attr("aria-labelledby", `${options.id}-heading`)
		.children(
			SectionHeading(h, { title: options.title, hint: options.count, id: `${options.id}-heading` }),
			children,
		)

const decodeRuleId = Schema.decodeUnknownOption(AlertRuleId)

export const AlertSourceCard = (h: H, issue: ErrorIssueDocument) => {
	const sourceRef = issue.sourceRef
	const ruleId = Option.getOrNull(decodeRuleId(sourceRef?.ruleId))
	const signalType = typeof sourceRef?.signalType === "string" ? sourceRef.signalType : null
	const groupKey = typeof sourceRef?.groupKey === "string" ? sourceRef.groupKey : null
	return Panel(h, { className: "shrink-0" }).children(
		PanelHeader(h, { title: "Alert source" }),
		VStack(h, { gap: "2", className: "px-4 py-3" }).children(
			Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
				"This issue is fed by alert rule incidents",
				signalType ? [` (${signalType})`] : [],
				groupKey && groupKey !== "__total__" ? [` for group "${groupKey}"`] : [],
				".",
			),
			ruleId === null
				? []
				: [
						TextLink(h, {
							href: hrefOf(AppRoute.AlertRule({ ruleId, search: {} })),
							size: "sm",
						}).children("View alert rule →"),
					],
		),
	)
}

import { PANEL_ROW_CLASS } from "./panels"
import { parseWarehouseDateTime } from "@maple/query-client"
import { countLabel, formatNumber, pluralize } from "@maple/ui/lib/format"
import { shortId } from "@maple/ui/lib/ids"
import { cn } from "@maple/ui/lib/utils"
import { IssueSeverity } from "@maple/domain/http"
import * as AsyncData from "@maple/views/data/async-data"
import { Number as Num, Schema, Array as Arr, String as Str, Option } from "effect"
import { docsUrl } from "../../kit/docs"
import { DocsLink } from "@maple/views/kit/DocsLink"
import {
	type DeployCheck,
	deployBefore,
	deployChecksOf,
	deployDataEndOf,
	isOpenDeploy,
	railOrder,
} from "./derive-deploys"
import { verdictBadge, verdictFigure } from "./Verdict"
import { ServiceDetailMessage as Message, type RetryTarget } from "./messages"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { Detail, Search } from "./state"
import type { Issue } from "./data"
import { DEPLOYS_EXPANDED, DEPLOYS_RAIL, serviceIssueHref, serviceIssuesHref } from "./state"
import { sectionCard } from "./panels"
import { SeverityBadge } from "../../kit/IssueSeverity"
import { firstLine, isResolvableSha } from "../../kit/commit-card"
import { CommitAvatar } from "../../kit/CommitCard"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { RelativeTime } from "../../kit/RelativeTime"
import { Button } from "@maple/views/kit/Button"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { ListRow } from "@maple/views/kit/ListRow"
import { Pressable } from "@maple/views/kit/Pressable"
import { Skeleton, SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<Message>

export type Clock = Readonly<{ nowMs: number; timeZone: string }>

const isIssueSeverity = Schema.is(IssueSeverity)

const issueSeverityBadge = (h: H, severity: string | null) =>
	SeverityBadge(
		h,
		severity !== null && isIssueSeverity(severity) ? severity : null,
		"w-[60px] justify-center",
	)

/** "new since 9b2f0d1": the window's deploy an issue first appeared after. */
const newSinceTag = (h: H, deploy: DeployCheck | undefined): ReadonlyArray<View.Content<Message>> =>
	deploy === undefined
		? []
		: [
				Typography(h, { size: "2xs", tone: "subtle", className: "hidden shrink-0 sm:inline" })
					.attr("title", `First seen after ${deploy.sha} deployed`)
					.children(
						"new since ",
						Typography(h, { mono: true }).children(shortReleaseLabel(deploy.sha)),
					),
			]

const issueLine = (
	h: H,
	issue: Issue,
	clock: Clock,
	hasSeverity: boolean,
	deploys: ReadonlyArray<DeployCheck>,
	dataEndMs: number,
	search: Search,
) =>
	ListRow(h, {
		density: "compact",
		className: PANEL_ROW_CLASS,
		href: serviceIssueHref(issue.id, search),
		leading: hasSeverity ? issueSeverityBadge(h, issue.severity) : undefined,
		title: TruncatedText(h, { text: issue.title, className: "font-normal" }),
		trailing: h.span.class("contents").children(
			newSinceTag(h, deployBefore(deploys, parseWarehouseDateTime(issue.firstSeenAt), dataEndMs)),
			Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
				formatNumber(issue.occurrenceCount),
				"×",
			),
			RelativeTime(h, {
				value: issue.lastSeenAt,
				...clock,
				variant: "orDate",
				mono: true,
				className: "w-14 text-right text-xs text-foreground-subtle",
			}),
		),
	})

const issuesFrame = (
	h: H,
	issuesHref: string,
	isLimited: boolean,
	children: ReadonlyArray<View.Content<Message>>,
) =>
	sectionCard(
		h,
		{
			title: "Open issues",
			action: HStack(h, { gap: "3" }).children(
				isLimited ? [Typography(h, { size: "2xs", tone: "muted" }).children("Latest 90 days")] : [],
				TextLink(h, { size: "xs", href: issuesHref }).children("View all →"),
			),
		},
		children,
	)

const loadError = (h: H, failure: LoadFailure, title: string, target: RetryTarget) =>
	ErrorState(h, {
		failure,
		title,
		variant: "quiet",
		onRetry: Message.ClickedRetry({ target }),
		className: "p-3",
	})

/** Skeleton, the "Couldn't load" line, or up to five issue rows. */
export const issuesPanel = (
	h: H,
	model: Detail,
	clock: Clock,
	isLimited: boolean,
	deploys: ReadonlyArray<DeployCheck>,
) => {
	const issuesHref = serviceIssuesHref(model.serviceName, model.search)
	return AsyncData.match(model.issues, {
		onIdle: () => issuesFrame(h, issuesHref, false, [SkeletonList(h, { rows: 4, className: "p-2" })]),
		onLoading: () => issuesFrame(h, issuesHref, false, [SkeletonList(h, { rows: 4, className: "p-2" })]),
		onFailure: (failure) =>
			issuesFrame(h, issuesHref, false, [loadError(h, failure, "Couldn't load issues", "Issues")]),
		onStale: ({ error: failure }) =>
			issuesFrame(h, issuesHref, false, [loadError(h, failure, "Couldn't load issues", "Issues")]),
		onRefreshing: (issues) =>
			issuesReady(
				h,
				issuesHref,
				issues,
				clock,
				isLimited,
				deploys,
				deployDataEndOf(model),
				model.search,
			),
		onSuccess: (issues) =>
			issuesReady(
				h,
				issuesHref,
				issues,
				clock,
				isLimited,
				deploys,
				deployDataEndOf(model),
				model.search,
			),
	})
}

const issuesReady = (
	h: H,
	issuesHref: string,
	issues: ReadonlyArray<Issue>,
	clock: Clock,
	isLimited: boolean,
	deploys: ReadonlyArray<DeployCheck>,
	dataEndMs: number,
	search: Search,
) => {
	const hasSeverity = Arr.some(issues, (issue) => issue.severity !== null)
	return issuesFrame(h, issuesHref, isLimited, [
		issues.length === 0
			? EmptyMessage(h).children("No open issues for this service")
			: h.div
					.class("space-y-px p-2")
					.children(
						Arr.map(issues, (issue) =>
							issueLine(h, issue, clock, hasSeverity, deploys, dataEndMs, search),
						),
					),
	])
}

/** Avatar · [line1 + chip / line2]. */
const rowFrame = (
	h: H,
	avatar: View.Content<Message>,
	line1: View.Content<Message>,
	chip: View.Content<Message>,
	line2: ReadonlyArray<View.Content<Message>>,
) =>
	HStack(h, { gap: "2.5", align: "start", className: "rounded-sm px-2 py-1.5" }).children(
		h.div.class("mt-0.5 shrink-0").children(avatar),
		VStack(h, { gap: "0.5", shrink: true, grow: true, className: "leading-tight" }).children(
			HStack(h, { gap: "2" }).children(
				h.div.class("min-w-0 flex-1 truncate text-ui").children(line1),
				chip,
			),
			HStack(h, {
				gap: "1.5",
				align: "baseline",
				className: "text-2xs text-muted-foreground",
			}).children(line2),
		),
	)

const rowMeta = (
	h: H,
	deploy: DeployCheck,
	clock: Clock,
	prefix: ReadonlyArray<View.Content<Message>>,
	showEnvironment: boolean,
): ReadonlyArray<View.Content<Message>> => {
	const figure = verdictFigure(deploy)
	return [
		...prefix,
		...(showEnvironment && deploy.environment !== ""
			? [Typography(h, { className: "shrink-0" }).children(deploy.environment)]
			: []),
		...(figure === undefined
			? []
			: [Typography(h, { numeric: true, className: "shrink-0" }).children(figure)]),
		RelativeTime(h, {
			value: deploy.firstSeenMs,
			...clock,
			variant: "orDate",
			mono: true,
			className: "ml-auto shrink-0 cursor-default text-foreground-subtle",
		}),
	]
}

const blankAvatar = (h: H) => h.span.class("block size-5 rounded-full bg-muted")

/** A service that reports versions just shipped nothing new; one that reports none gets the setup hint. */
const deploysEmpty = (h: H, model: Detail) => {
	// Only a settled overview with no versions earns the setup hint; until it answers, stay neutral.
	const hasNoVersions = AsyncData.getOrElse(
		AsyncData.map(model.overview, (overview) => overview.releases.length === 0),
		() => false,
	)
	if (!hasNoVersions) return EmptyMessage(h).children("No new version appeared in traffic in this window")
	return EmptyMessage(h, { className: "flex flex-col items-center gap-1" }).children(
		h.span("No versioned traffic in this window"),
		Typography(h, { tone: "subtle" }).children(
			"To identify a revision, spans need the",
			" ",
			InlineCode(h).children("vcs.ref.head.revision"),
			" resource attribute.",
		),
		h.span.class("mt-1").children(DocsLink(h, docsUrl("github"))),
	)
}

/** One CTA when the first resolvable sha failed as "not connected". */
const connectRepoFooter = (
	h: H,
	model: Detail,
	deploys: ReadonlyArray<DeployCheck>,
): ReadonlyArray<View.Content<Message>> => {
	const commit = Option.match(
		Arr.findFirst(deploys, (deploy) => isResolvableSha(deploy.sha)),
		{ onNone: () => undefined, onSome: (first) => model.commits[first.sha] },
	)
	const isNotConnected =
		commit !== undefined &&
		AsyncData.isFailure(commit) &&
		Str.endsWith("IntegrationsNotConnectedError")(commit.error.tag)
	return isNotConnected
		? [
				h.div
					.class("border-t px-4 py-2 text-xs")
					.children(
						TextLink(h, { href: "/sources/new?integration=github" }).children(
							"Connect a repository to resolve commits",
							h.span.attr("aria-hidden", "true").children("→"),
						),
					),
			]
		: []
}

const deploysFrame = (
	h: H,
	action: View.Content<Message> | undefined,
	children: ReadonlyArray<View.Content<Message>>,
) => sectionCard(h, { title: "Versions first seen in traffic", action }, children)

/** Flagged first, then newest; eight rows until expanded (fifty at most). */
export const deploysPanel = (h: H, model: Detail, clock: Clock) =>
	AsyncData.match(model.deploys, {
		onIdle: () => deploysLoading(h),
		onLoading: () => deploysLoading(h),
		onFailure: (failure) =>
			deploysFrame(h, undefined, [loadError(h, failure, "Couldn't load deploys", "Deploys")]),
		onStale: ({ error: failure }) =>
			deploysFrame(h, undefined, [loadError(h, failure, "Couldn't load deploys", "Deploys")]),
		onRefreshing: () => deploysReady(h, model, clock),
		onSuccess: () => deploysReady(h, model, clock),
	})

const deploysLoading = (h: H) =>
	deploysFrame(h, undefined, [
		SkeletonList(h, { rows: 4, className: "p-2", renderRow: () => deploySkeleton(h) }),
	])

const deploysReady = (h: H, model: Detail, clock: Clock) => {
	const deploys = railOrder(deployChecksOf(model))
	const environments = new Set(Arr.map(deploys, (deploy) => deploy.environment)).size
	const showEnvironment = environments > 1
	const versions = new Set(Arr.map(deploys, (deploy) => deploy.sha)).size
	const rowLabel = showEnvironment ? "check" : "version"
	const isExpanded = model.isDeploysExpanded
	const visible = deploys.slice(0, isExpanded ? DEPLOYS_EXPANDED : DEPLOYS_RAIL)
	const hiddenCount = Num.subtract(deploys.length, visible.length)
	return deploysFrame(
		h,
		deploys.length === 0
			? undefined
			: Typography(h, { size: "xs", tone: "subtle" }).children(
					countLabel(versions, "version"),
					showEnvironment ? " across " + countLabel(environments, "environment") : "",
					" in this window",
				),
		deploys.length === 0
			? [deploysEmpty(h, model)]
			: [
					h.div.class(cn("space-y-px p-2", isExpanded && "max-h-96 overflow-y-auto")).children(
						Arr.map(visible, (deploy) => deployRow(h, model, deploy, clock, showEnvironment)),
						isExpanded && hiddenCount > 0
							? [
									h.div
										.class("px-2 py-1.5 text-center text-2xs text-foreground-subtle")
										.children(
											`…and ${hiddenCount} more ${pluralize(hiddenCount, rowLabel)} in this window`,
										),
								]
							: [],
					),
					...(deploys.length > DEPLOYS_RAIL
						? [
								h.div
									.class("border-t p-1")
									.children(
										Button(
											h,
											{ variant: "ghost-muted", size: "sm", className: "w-full" },
											[
												isExpanded
													? "Show fewer"
													: deploys.length <= DEPLOYS_EXPANDED
														? `Show all ${countLabel(deploys.length, rowLabel)}`
														: `Show latest ${countLabel(DEPLOYS_EXPANDED, rowLabel)}`,
											],
										).on("click", Message.ClickedToggleDeploys()),
									),
							]
						: []),
					...connectRepoFooter(h, model, deploys),
				],
	)
}

/** `shortReleaseLabel`: a full sha shortened, any other reference verbatim. */
const shortReleaseLabel = (sha: string): string => (isResolvableSha(sha) ? shortId(sha, "sha") : sha)

/** The commit hover card's trigger. TODO(commit-hover-card): the card itself is not ported. */
const commitTrigger = (h: H, className: string, label: string) =>
	h.span.class(cn("cursor-default", className)).attr("data-slot", "hover-card-trigger").children(label)

const deploySkeleton = (h: H) =>
	HStack(h, { gap: "2.5", align: "start", className: "px-2 py-1.5" }).children(
		Skeleton(h, { className: "mt-0.5 size-5 shrink-0 rounded-full" }),
		VStack(h, { gap: "1", shrink: true, grow: true }).children(
			Skeleton(h, { className: "h-3.5 w-3/4" }),
			Skeleton(h, { className: "h-3 w-1/2" }),
		),
	)

/** A row opens the deploy's drawer; the open one keeps its lane. */
const deployRow = (h: H, model: Detail, deploy: DeployCheck, clock: Clock, showEnvironment: boolean) =>
	Pressable(h, {
		selectedLane: isOpenDeploy(model.search, deploy),
		className: "block w-full rounded-sm text-left hover:bg-surface-sunken active:bg-surface-sunken",
	})
		.key(`${deploy.sha}-${deploy.environment}`)
		.on("click", Message.ClickedDeploy({ sha: deploy.sha, environment: deploy.environment }))
		.children(deployRowContent(h, model, deploy, clock, showEnvironment))

const deployRowContent = (
	h: H,
	model: Detail,
	deploy: DeployCheck,
	clock: Clock,
	showEnvironment: boolean,
) => {
	const chip = verdictBadge(h, deploy)
	if (!isResolvableSha(deploy.sha)) {
		const label = shortId(deploy.sha, "generic", { length: 24, ellipsis: true })
		return rowFrame(
			h,
			blankAvatar(h),
			Typography(h, { size: "xs", tone: "foreground", mono: true }).children(label),
			chip,
			rowMeta(
				h,
				deploy,
				clock,
				[h.span.class("shrink-0").children("deployment reference")],
				showEnvironment,
			),
		)
	}
	const fallback = () =>
		rowFrame(
			h,
			blankAvatar(h),
			commitTrigger(h, "font-mono text-xs text-foreground", shortReleaseLabel(deploy.sha)),
			chip,
			rowMeta(
				h,
				deploy,
				clock,
				[h.span.class("shrink-0").children("commit unresolved")],
				showEnvironment,
			),
		)
	return AsyncData.match(model.commits[deploy.sha] ?? AsyncData.Loading(), {
		onIdle: () => deploySkeleton(h),
		onLoading: () => deploySkeleton(h),
		onFailure: fallback,
		onStale: fallback,
		onRefreshing: (commit) => resolvedRow(h, deploy, commit, chip, clock, showEnvironment),
		onSuccess: (commit) => resolvedRow(h, deploy, commit, chip, clock, showEnvironment),
	})
}

const resolvedRow = (
	h: H,
	deploy: DeployCheck,
	commit: Readonly<{
		message: string
		authorLogin: string | null
		authorName: string | null
		authorAvatarUrl: string | null
	}>,
	chip: View.Content<Message>,
	clock: Clock,
	showEnvironment: boolean,
) => {
	const author = commit.authorLogin ?? commit.authorName ?? "Unknown author"
	const subject = firstLine(commit.message)
	return rowFrame(
		h,
		CommitAvatar(h, commit.authorAvatarUrl, author),
		commitTrigger(h, "text-foreground", subject === "" ? shortReleaseLabel(deploy.sha) : subject),
		chip,
		rowMeta(
			h,
			deploy,
			clock,
			[
				Typography(h, { truncate: true, className: "min-w-0" }).children(author),
				Typography(h, { mono: true, className: "shrink-0" })
					.attr("title", deploy.sha)
					.children(shortId(deploy.sha, "sha")),
			],
			showEnvironment,
		),
	)
}

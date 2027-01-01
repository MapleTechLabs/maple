import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-client"
import { formatErrorRate, formatLatency, formatNumber, formatRate } from "@maple/ui/lib/format"
import { shortId } from "@maple/ui/lib/ids"
import { LinkButton } from "@maple/views/kit/Button"
import { Dialog } from "@maple/views/kit/Dialog"
import { DialogFooter, DialogPanel, DialogPortal } from "@maple/views/kit/DialogView"
import { Badge } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { ListRow } from "@maple/views/kit/ListRow"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { vstackClass } from "@maple/views/kit/stack.helpers"
import { Number as Num, Array as Arr } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { firstLine, isResolvableSha } from "../../kit/commit-card"
import { AppRoute, hrefOf } from "../../route"
import { RelativeTime } from "../../kit/RelativeTime"
import { SectionHeading } from "../../kit/SectionHeading"
import { SheetDetailHeader } from "../../kit/SheetDetailHeader"
import { StatRail, StatRailItem } from "../../kit/StatRail"
import type { Issue } from "./data"
import {
	afterSeconds,
	DEPLOY_OPERATIONS_LIMIT,
	type OperationChange,
	operationChanges,
	sidesOf,
} from "./deploy-peek-derive"
import {
	type DeployCheck,
	dataEndOf,
	deployBefore,
	deployChecks,
	deployDataEndOf,
	isErrorRateUp,
	isP95Up,
	isSameDeploy,
} from "./derive-deploys"
import { ServiceDetailMessage as Message } from "./messages"
import { PANEL_ROW_CLASS } from "./panels"
import { type Detail, deployPeekOf, serviceIssueHref } from "./state"
import { verdictBadge } from "./Verdict"

// The deploy drawer over the Overview (`?deploy=`): one deploy's before and after, the operations it
// moved, the issues first seen since and where else the commit shipped.

type H = Html.H<Message>

const DIALOG_ID = "service-deploy-peek"
const OPERATIONS_SHOWN = 8

const shaLabel = (sha: string) => (isResolvableSha(sha) ? shortId(sha, "sha") : sha)

const header = (h: H, model: Detail, check: DeployCheck) => {
	const data = model.commits[check.sha]
	const commit = data !== undefined && AsyncData.isSuccess(data) ? data.data : null
	const subject = commit === null ? "" : firstLine(commit.message)
	const author = commit?.authorLogin ?? commit?.authorName ?? null
	return SheetDetailHeader(h, {
		dialogId: DIALOG_ID,
		kind: "Deploy",
		title: [subject === "" ? shaLabel(check.sha) : subject],
		mono: subject === "",
		adornment: verdictBadge(h, check),
		description: `${model.serviceName} deploy ${check.sha}`,
		meta: [
			Typography(h, { size: "xs", mono: true, tone: "muted" })
				.attr("title", check.sha)
				.children(shaLabel(check.sha)),
			...(author === null ? [] : [Typography(h, { size: "xs", tone: "muted" }).children(author)]),
			...(check.environment === ""
				? []
				: [Badge(h, { size: "xs", variant: "meta" }).children(check.environment)]),
			RelativeTime(h, {
				value: check.firstSeenMs,
				nowMs: model.nowMs ?? 0,
				timeZone: model.context.timeZone,
				variant: "orDate",
				className: "text-xs text-muted-foreground",
			}),
		],
		className: "border-b pb-4",
	})
}

/** The two sides cover different minutes while a deploy verifies, so they compare as rates. */
const comparison = (h: H, check: DeployCheck, dataEndMs: number) => {
	const errorsUp = isErrorRateUp(check.before.errorRate, check.after.errorRate)
	const slower = isP95Up(check.before.p95Ms, check.after.p95Ms)
	return VStack(h, { gap: "2" }).children(
		SectionHeading(h, {
			title:
				check.minutes === 0
					? `Since this deploy, against the ${check.windowMinutes} minutes before`
					: check.minutes < check.windowMinutes
						? `First ${check.minutes} of ${check.windowMinutes} minutes, against the ${check.windowMinutes} before`
						: `First ${check.windowMinutes} minutes, against the ${check.windowMinutes} before`,
		}),
		StatRail(h, { columns: 3, className: "w-full overflow-hidden" }).children(
			StatRailItem(h, {
				eyebrow: "Requests",
				value: formatRate(Num.divideUnsafe(check.after.spans, afterSeconds(check, dataEndMs))),
				hint: "/s",
				subline: `before ${formatRate(Num.divideUnsafe(check.before.spans, Num.multiply(check.windowMinutes, 60)))}/s`,
				compact: true,
			}),
			StatRailItem(h, {
				eyebrow: "Error rate",
				value: formatErrorRate(check.after.errorRate),
				tone: errorsUp ? "crit" : "neutral",
				subline: `before ${formatErrorRate(check.before.errorRate)}`,
				compact: true,
			}),
			StatRailItem(h, {
				eyebrow: "p95 latency",
				value: formatLatency(check.after.p95Ms),
				tone: slower ? "warn" : "neutral",
				subline: `before ${formatLatency(check.before.p95Ms)}`,
				compact: true,
			}),
		),
	)
}

const CHANGE_BADGE = {
	"errors-up": { label: "Errors up", variant: "crit" },
	slower: { label: "Slower", variant: "warn" },
	new: { label: "New", variant: "info" },
	"few-before": { label: "Few before", variant: "muted" },
	faster: { label: "Faster", variant: "ok" },
	steady: { label: "Steady", variant: "muted" },
} as const

/** "errors 0.2% → 10% · p95 86ms → 131ms", or the after figures alone for a new operation. */
const operationFigures = (change: OperationChange): string => {
	const { before, after } = change
	// A New operation's few earlier calls are no baseline: it shows its after figures alone.
	return before === undefined || change.change === "new" || change.change === "few-before"
		? `errors ${formatErrorRate(after.errorRate)} · p95 ${formatLatency(after.p95DurationMs)}`
		: `errors ${formatErrorRate(before.errorRate)} → ${formatErrorRate(after.errorRate)} · p95 ${formatLatency(before.p95DurationMs)} → ${formatLatency(after.p95DurationMs)}`
}

/** The service's spans after the deploy, one operation's or all of them. */
const afterTracesHref = (
	serviceName: string,
	check: DeployCheck,
	dataEndMs: number,
	spanNames?: ReadonlyArray<string>,
) => {
	const after = sidesOf(check, dataEndMs).after
	return hrefOf(
		AppRoute.Traces({
			search: {
				services: [serviceName],
				spanNames,
				// A service behind another one never starts a trace: list its spans.
				rootOnly: false,
				deploymentEnvs: check.environment === "" ? undefined : [check.environment],
				startTime: formatWarehouseDateTime(after.startMs),
				endTime: formatWarehouseDateTime(after.endMs),
			},
		}),
	)
}

const operationRow = (h: H, change: OperationChange, href: string) =>
	ListRow(h, {
		href,
		density: "compact",
		className: PANEL_ROW_CLASS,
		leading: Badge(h, {
			size: "xs",
			variant: CHANGE_BADGE[change.change].variant,
			className: "w-16 justify-center",
		}).children(CHANGE_BADGE[change.change].label),
		title: TruncatedText(h, { text: change.spanName, mono: true, className: "text-xs font-normal" }),
		wrapMeta: true,
		meta: Typography(h, { size: "2xs", numeric: true, tone: "muted" }).children(operationFigures(change)),
	})

const retry = Message.ClickedRetry({ target: "DeployPeek" })

/**
 * The operations rollup has no commit, so its after side is every version serving then; and it
 * counts every span, not only the entry spans the comparison counts, so no share can be read off it.
 */
const operationsSection = (h: H, model: Detail, check: DeployCheck, dataEndMs: number) =>
	VStack(h, { gap: "2" }).children(
		SectionHeading(h, { title: "Operations it moved" }),
		AsyncData.matchData(AsyncData.all([model.deployBefore, model.deployAfter]), {
			onEmpty: () => SkeletonList(h, { rows: 4 }),
			onFailure: (failure) =>
				ErrorState(h, { failure, title: "Couldn't load operations", onRetry: retry }),
			onData: ([before, after]) => {
				const changes = operationChanges(before, after, DEPLOY_OPERATIONS_LIMIT)
				return changes.length === 0
					? EmptyMessage(h).children("Too little traffic after the deploy to compare operations")
					: VStack(h, { gap: "1" }).children(
							Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(
								"These count every version serving after the deploy, not only this one.",
							),
							VStack(h, { gap: "0" }).children(
								Arr.map(changes.slice(0, OPERATIONS_SHOWN), (change) =>
									operationRow(
										h,
										change,
										afterTracesHref(model.serviceName, check, dataEndMs, [
											change.spanName,
										]),
									),
								),
							),
							changes.length <= OPERATIONS_SHOWN
								? null
								: Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(
										`${Num.subtract(changes.length, OPERATIONS_SHOWN)} more not shown`,
									),
						)
			},
		}),
	)

const issuesSection = (h: H, issues: ReadonlyArray<Issue>, page: Pick<Detail, "search" | "window">) =>
	issues.length === 0
		? null
		: VStack(h, { gap: "2" }).children(
				SectionHeading(h, { title: "Open issues first seen since", count: String(issues.length) }),
				VStack(h, { gap: "0" }).children(
					Arr.map(issues, (issue) =>
						ListRow(h, {
							density: "compact",
							className: PANEL_ROW_CLASS,
							href: serviceIssueHref(issue.id, page),
							title: TruncatedText(h, { text: issue.title, className: "font-normal" }),
							trailing: Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
								formatNumber(issue.occurrenceCount),
								"×",
							),
						}),
					),
				),
			)

/** The commit's other deploys: other environments of this service, then other services. */
const shippedSection = (h: H, model: Detail, check: DeployCheck, dataEndMs: number) => {
	if (AsyncData.isFailure(model.shipped))
		return VStack(h, { gap: "2" }).children(
			SectionHeading(h, { title: "Also shipped to" }),
			ErrorState(h, {
				failure: model.shipped.error,
				title: "Couldn't look up the commit's other deploys",
				onRetry: retry,
			}),
		)
	const others = AsyncData.getOrElse(
		AsyncData.map(model.shipped, (shipped) =>
			Arr.filter(
				deployChecks(
					shipped,
					Num.ReducerMin.combine(dataEndMs, parseWarehouseDateTime(shipped.readUntil)),
				),
				(other) =>
					!(other.serviceName === model.serviceName && other.environment === check.environment),
			),
		),
		() => [],
	)
	if (others.length === 0) return null
	const timeSearch = {
		startTime: model.search.startTime,
		endTime: model.search.endTime,
		timePreset: model.search.timePreset,
	}
	return VStack(h, { gap: "2" }).children(
		SectionHeading(h, { title: "Also shipped to" }),
		VStack(h, { gap: "0" }).children(
			Arr.map(others, (other) =>
				ListRow(h, {
					density: "compact",
					className: PANEL_ROW_CLASS,
					href: hrefOf(
						AppRoute.Service({
							serviceName: other.serviceName,
							// The same window, so the deploy is still in it when the page lands.
							search: {
								...timeSearch,
								deploy: other.sha,
								deployEnv: other.environment === "" ? undefined : other.environment,
								environments: other.environment === "" ? undefined : [other.environment],
							},
						}),
					),
					title: HStack(h, { gap: "2", shrink: true }).children(
						ServiceLabel(h, { serviceName: other.serviceName }),
						other.environment === ""
							? null
							: Typography(h, { size: "xs", tone: "muted" }).children(other.environment),
					),
					trailing: verdictBadge(h, other),
				}),
			),
		),
	)
}

const footer = (h: H, serviceName: string, check: DeployCheck, dataEndMs: number) =>
	DialogFooter(h, "sheet", "flex-row items-center gap-3 border-t").children(
		LinkButton(
			h,
			{
				size: "sm",
				variant: "outline",
				href: afterTracesHref(serviceName, check, dataEndMs),
			},
			["Traces after the deploy", Icon(h, "ArrowRightIcon")],
		),
	)

/** The page's open issues an issue tag gives to this deploy. */
const deployIssues = (model: Detail, deploys: ReadonlyArray<DeployCheck>, check: DeployCheck) =>
	Arr.filter(
		AsyncData.getOrElse(model.issues, () => []),
		(issue) =>
			isSameDeploy(
				deployBefore(deploys, parseWarehouseDateTime(issue.firstSeenAt), deployDataEndOf(model)),
				check,
			),
	)

const content = (
	h: H,
	model: Detail,
	deploys: ReadonlyArray<DeployCheck>,
	check: DeployCheck,
): ReadonlyArray<View.Content<Message>> => {
	const dataEndMs = dataEndOf(model)
	return [
		header(h, model, check),
		DialogPanel(h, "sheet", DIALOG_ID, { className: vstackClass({ gap: "6" }) }).children(
			comparison(h, check, dataEndMs),
			operationsSection(h, model, check, dataEndMs),
			issuesSection(h, deployIssues(model, deploys, check), model),
			shippedSection(h, model, check, dataEndMs),
		),
		footer(h, model.serviceName, check, dataEndMs),
	]
}

/** The drawer; its content renders only while a deploy is open. */
export const DeployPeek = (h: H, model: Detail, deploys: ReadonlyArray<DeployCheck>) => {
	const check = deployPeekOf(model)
	return Dialog(h, {
		key: DIALOG_ID,
		props: {
			id: DIALOG_ID,
			kind: "sheet",
			open: check !== null,
			hasTrigger: false,
			isPopupFocused: true,
		},
		onEmit: (event) => (event._tag === "RequestedClose" ? Message.ClosedDeploy() : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, { className: "p-0", side: "right", size: "detail" })?.children(
				check === null ? [] : content(h, model, deploys, check),
			) ?? h.text(""),
	})
}

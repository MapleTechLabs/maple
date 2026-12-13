// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** GitHub's Choose data and Go live steps in `/sources/new` (Effect UI), as `view-flow-github`. */
import type { GithubIntegrationStatus, GithubRepoSummary } from "@maple/domain/http"
import { countLabel, EMPTY_VALUE } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Icon } from "@maple/views/kit/Icon"
import { Meter } from "@maple/views/kit/Meter"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { columnClass } from "@maple/views/kit/column.helpers"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import { CHANGE_LATER_NOTE, FlowColumns, StatusRow, StepCard } from "../../../kit/ConnectFlow"
import { ColumnHead, DataTable } from "../../../kit/DataTable"
import { type CheckRow, LiveChecklist } from "../../../kit/LiveChecklist"
import type { FlowStage } from "../../sources/connect/flow"
import {
	activeRepos,
	ConnectStep,
	type GithubFlowH as H,
	type GithubFlowInputs,
	InstallButton,
	ShowsUpRail,
} from "./github-flow"
import { SYNC_PRESENTATION } from "./github-repos"
import { Features, ReconnectButton } from "./github-view"
import type { GithubCardMessage as Msg } from "./github-model"

const syncRow = (
	h: H,
	repos: ReadonlyArray<GithubRepoSummary>,
	discovery: GithubIntegrationStatus["repositoryDiscovery"],
): CheckRow<Msg> => {
	if (discovery?._tag === "Pending")
		return {
			state: "working",
			title: "Discovering repositories",
			detail: "Maple is reading the repositories granted to this installation.",
		}
	if (discovery?._tag === "Failed")
		return { state: "failed", title: "Repository discovery failed", detail: discovery.message }
	const total = repos.length
	const synced = Arr.filter(repos, (repo) => repo.syncStatus === "ready").length
	const failed = Arr.filter(repos, (repo) => repo.syncStatus === "error")
	const syncing = Arr.filter(repos, (repo) => repo.syncStatus === "backfilling").length
	if (total === 0)
		return {
			state: "failed",
			title: "No repositories granted",
			detail: "Change repos on GitHub to grant Maple at least one.",
		}
	if (failed.length > 0)
		return {
			state: "failed",
			title: "Repositories synced",
			detail: `${synced} synced, ${countLabel(failed.length, "sync")} failed: ${failed[0]?.lastSyncError ?? "unknown error"}`,
		}
	if (synced < total)
		return {
			state: "working",
			title: "Repositories syncing",
			detail: `${synced} synced, ${syncing} syncing, ${Num.subtract(Num.subtract(total, synced), syncing)} queued. Commit history backfills in the background.`,
			extra: Meter(h, {
				value: synced,
				max: total,
				label: "Repositories synced",
				className: "mt-1 max-w-sm",
			}),
		}
	return { state: "done", title: "Repositories synced", detail: `${synced} of ${total} synced` }
}

const accessRow = (status: GithubIntegrationStatus, repos: number): CheckRow<Msg> =>
	status.connected
		? {
				state: "done",
				title: "Access works",
				detail: `The Maple GitHub App can read ${countLabel(repos, "repository", "repositories")}${status.accountLogin === null ? "" : ` on ${status.accountLogin}`}`,
			}
		: {
				state: "failed",
				title: "Access lost",
				detail:
					status.state === "suspended"
						? "GitHub suspended the Maple GitHub App. Reconnect to resume."
						: "The Maple GitHub App was uninstalled on GitHub. Reconnect to resume.",
			}

const RepoTable = (h: H, repos: ReadonlyArray<GithubRepoSummary>) =>
	DataTable(
		h,
		{ ariaLabel: "GitHub repositories" },
		[
			ColumnHead(h, { label: "Repository", width: columnClass({ min: "48" }) }),
			ColumnHead(h, { label: "Tracked branch", width: "w-36" }),
			ColumnHead(h, { label: "Status", width: "w-28", align: "right" }),
		],
		Arr.map(repos, (repo) => {
			const presentation = SYNC_PRESENTATION[repo.syncStatus]
			return HStack(h, {
				gap: "4",
				className: typographyClass({ size: "sm", className: stripClass("row") }),
			}).children(
				h.span.class("w-0 min-w-48 flex-1 truncate").children(repo.fullName),
				h.span
					.class("w-36 shrink-0 truncate font-mono text-xs text-muted-foreground")
					.children(repo.trackedBranch ?? EMPTY_VALUE),
				HStack(h, {
					as: "span",
					inline: true,
					gap: "1",
					justify: "end",
					className: cn("w-28 shrink-0 text-xs", presentation.tone),
				}).children(
					Icon(h, presentation.icon, {
						size: 12,
						className: presentation.spin ? "animate-spin" : undefined,
					}),
					presentation.label,
				),
			)
		}),
	)

const LiveStep = (h: H, { props, status }: GithubFlowInputs) => {
	const repos = status === null ? [] : activeRepos(status)
	const discovery = status?.repositoryDiscovery
	const isDiscovering = discovery?._tag === "Pending"
	const discoveryFailed = discovery?._tag === "Failed"
	const unsynced = Arr.filter(repos, (repo) => repo.syncStatus !== "ready")
	const isLive =
		status !== null &&
		status.connected &&
		!isDiscovering &&
		!discoveryFailed &&
		repos.length > 0 &&
		Arr.every(repos, (repo) => repo.syncStatus === "ready")
	return FlowColumns(
		h,
		[
			LiveChecklist(h, {
				saved: "Saved as a source. Safe to leave; sync keeps running.",
				title: isLive ? "GitHub is live" : "Going live",
				rows:
					status === null
						? [{ state: "waiting", title: "Waiting for GitHub's status" }]
						: isDiscovering || discoveryFailed
							? [syncRow(h, repos, status.repositoryDiscovery)]
							: [
									accessRow(status, repos.length),
									syncRow(h, repos, status.repositoryDiscovery),
								],
			}),
			discoveryFailed
				? ReconnectButton(h, props)
				: status !== null && !status.connected && !isDiscovering
					? InstallButton(h, props, "Reconnect GitHub")
					: null,
			// Once everything synced the checklist says so; the table only lists what still needs a look.
			unsynced.length > 0 ? RepoTable(h, unsynced) : null,
		],
		ShowsUpRail(h),
	)
}

/** Choose data: CI traces and PR review, saved as they flip. */
const ChooseStep = (h: H, { props, model, status }: GithubFlowInputs) => {
	const discovery = status?.repositoryDiscovery
	return FlowColumns(
		h,
		[
			StepCard(
				h,
				{ icon: "SlidersIcon", title: "Choose what Maple does", note: CHANGE_LATER_NOTE },
				status === null
					? [Skeleton(h, { className: "h-32 w-full" })]
					: [Features(h, props, model, status, "flow")],
			),
			// Discovery can still be running (or have failed) when Connect hands over.
			discovery?._tag === "Pending"
				? StatusRow(h, { tone: "working", text: "Discovering repositories…" })
				: null,
			discovery?._tag === "Failed" ? StatusRow(h, { tone: "error", text: discovery.message }) : null,
			discovery?._tag === "Failed" ? ReconnectButton(h, props) : null,
		],
		ShowsUpRail(h),
	)
}

export const GithubFlowView = (h: H, stage: FlowStage, inputs: GithubFlowInputs) =>
	stage === "live"
		? LiveStep(h, inputs)
		: stage === "choose"
			? ChooseStep(h, inputs)
			: ConnectStep(h, inputs)

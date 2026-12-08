// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * GitHub's repositories on its card, as `page/integrations/view-github-repos`: the synced list with
 * each repository's tracked branch picker, the removed ones, and their two confirmations.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { GithubIntegrationStatus, GithubRepoSummary, VcsRepoSyncStatus } from "@maple/domain/http"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { Item, ItemContent, ItemMedia } from "@maple/views/kit/Item"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { RevealIcon } from "@maple/views/kit/RevealIcon"
import { DividedList } from "@maple/views/kit/Rule"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import type { IconName } from "@maple/views/kit/icon.helpers"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr } from "effect"
import { RelativeTime } from "../../../kit/RelativeTime"
import type { ProviderCardProps } from "../detail/provider-card"
import { BranchSelector } from "./github-branches"
import { GithubCardMessage as Msg, type GithubCardModel } from "./github-model"

type H = Html.H<Msg>

/** The installation's repository discovery failed; reconnecting runs it again. */
const DISCOVERY_FAILURE: LoadFailure = {
	_tag: "@maple/web/github/DiscoveryFailed",
	type: "api_error",
	code: "github_discovery_failed",
	title: "Couldn't discover repositories",
	message: "Reconnect GitHub to try again.",
	retryable: false,
	recovery: "none",
}

export const SYNC_PRESENTATION = {
	ready: { label: "Synced", tone: "text-severity-info", icon: "CircleCheckIcon", spin: false },
	backfilling: { label: "Syncing", tone: "text-severity-info", icon: "LoaderIcon", spin: true },
	pending: { label: "Queued", tone: "text-muted-foreground", icon: "ClockIcon", spin: false },
	error: { label: "Sync failed", tone: "text-severity-error", icon: "CircleWarningIcon", spin: false },
} satisfies {
	readonly [K in VcsRepoSyncStatus]: { label: string; tone: string; icon: IconName; spin: boolean }
}

const RepoLink = (h: H, repo: GithubRepoSummary) =>
	HStack(h, { gap: "2" }).children(
		TextLink(h, {
			href: repo.htmlUrl,
			tone: "inherit",
			weight: "medium",
			size: "sm",
			className: "group max-w-full truncate",
		})
			.attrs({ target: "_blank", rel: "noreferrer" })
			.children(
				Typography(h, { truncate: true }).attr("title", repo.fullName).children(repo.fullName),
				RevealIcon(h, "ExternalLinkIcon", { size: 12 }),
			),
		repo.isPrivate &&
			Badge(h, { variant: "outline", size: "sm", className: "shrink-0" }).children("Private"),
	)

const RepoRow = (h: H, props: ProviderCardProps, model: GithubCardModel, repo: GithubRepoSummary) => {
	const presentation = SYNC_PRESENTATION[repo.syncStatus]
	const error = repo.syncStatus === "error" && repo.lastSyncError !== null && repo.lastSyncError !== ""
	return Item(h, { variant: "flush", size: "lg", tag: "li" }).children(
		ItemMedia(h).children(
			Icon(h, presentation.icon, {
				size: 16,
				className: cn(presentation.tone, presentation.spin && "animate-spin"),
			}),
		),
		ItemContent(h, "gap-0").children(
			RepoLink(h, repo),
			HStack(h, { gap: "1.5", align: "center", className: "text-xs" }).children(
				h.span.class(presentation.tone).children(presentation.label),
				error
					? TruncatedText(
							h,
							{ text: repo.lastSyncError ?? "", className: "text-muted-foreground" },
							["· ", repo.lastSyncError ?? ""],
						)
					: repo.lastSyncedAt !== null &&
							repo.lastSyncedAt !== 0 &&
							Typography(h, { tone: "muted" }).children(
								"· ",
								RelativeTime(h, {
									value: repo.lastSyncedAt,
									nowMs: props.nowMs,
									timeZone: props.timeZone,
								}),
							),
			),
		),
		repo.prReviewEnabled &&
			Badge(h, { variant: "outline", size: "sm", className: "shrink-0" })
				.attr("title", "Maple reviews this repository's pull requests")
				.children("Reviewed"),
		BranchSelector(h, model, repo),
	)
}

const SyncCount = (h: H, glyph: View.Content<Msg>, count: number, label: string) =>
	HStack(h, { gap: "1", as: "span" }).children(glyph, String(count), ` ${label}`)

const RemovedRow = (h: H, model: GithubCardModel, repo: GithubRepoSummary) =>
	Item(h, { variant: "flush", size: "lg", tag: "li" }).children(
		ItemMedia(h).children(Icon(h, "CircleWarningIcon", { size: 16, className: "text-severity-warn" })),
		ItemContent(h, "gap-0").children(
			RepoLink(h, repo),
			Typography(h, { size: "xs", tone: "muted", as: "div" }).children(
				"Access removed on GitHub · commit history kept",
			),
		),
		Button(
			h,
			{
				size: "sm",
				variant: "destructive-outline",
				className: "shrink-0",
				isDisabled: model.deletingRepo !== null,
				isLoading: model.deletingRepo === repo.id,
			},
			[Icon(h, "TrashIcon"), "Delete"],
		).on("click", Msg.ClickedRepoDelete({ repoId: repo.id })),
	)

const Counts = (h: H, active: ReadonlyArray<GithubRepoSummary>) => {
	const synced = Arr.filter(active, (repo) => repo.syncStatus === "ready").length
	const syncing = Arr.filter(
		active,
		(repo) => repo.syncStatus === "pending" || repo.syncStatus === "backfilling",
	).length
	const failed = Arr.filter(active, (repo) => repo.syncStatus === "error").length
	return HStack(h, { gap: "3", className: typographyClass({ size: "xs", tone: "muted" }) }).children(
		synced > 0 &&
			SyncCount(
				h,
				Icon(h, "CircleCheckIcon", { size: 14, className: "text-severity-info" }),
				synced,
				"synced",
			),
		syncing > 0 && SyncCount(h, Spinner(h, "text-severity-info", 13), syncing, "syncing"),
		failed > 0 &&
			SyncCount(
				h,
				Icon(h, "CircleWarningIcon", { size: 14, className: "text-severity-error" }),
				failed,
				"failed",
			),
	)
}

/** A discovery in flight or failed sits above repositories already synced, never in their place. */
const DiscoveryNotice = (h: H, status: GithubIntegrationStatus): View.Content<Msg> | null => {
	const discovery = status.repositoryDiscovery
	if (discovery?._tag === "Pending")
		return HStack(h, {
			gap: "2.5",
			align: "center",
			className: "px-4 py-6 text-sm text-muted-foreground",
		}).children(Spinner(h, undefined, 16), "Discovering repositories…")
	if (discovery?._tag === "Failed")
		return ErrorState(h, {
			failure: DISCOVERY_FAILURE,
			message: discovery.message,
			variant: "inline",
			secondaryAction: { label: "Reconnect GitHub", onClick: Msg.ClickedConnect() },
			className: "px-4",
		})
	return null
}

export const RepositoriesPanels = (
	h: H,
	props: ProviderCardProps,
	model: GithubCardModel,
	status: GithubIntegrationStatus,
) => {
	const active = Arr.filter(status.repositories, (repo) => repo.status === "active")
	const removed = Arr.filter(status.repositories, (repo) => repo.status === "removed")
	const notice = DiscoveryNotice(h, status)
	return [
		Panel(h).children(
			PanelHeader(h, {
				content: Heading(h, { level: 3, variant: "subsection" }).children(
					"Repositories",
					h.span.class("ml-1.5 text-muted-foreground").children(String(active.length)),
				),
				action: active.length > 0 ? Counts(h, active) : undefined,
			}),
			notice,
			active.length > 0
				? DividedList(h, { as: "ul", bordered: false }).children(
						...Arr.map(active, (repo) => RepoRow(h, props, model, repo)),
					)
				: notice === null &&
						removed.length === 0 &&
						h.p
							.class("px-4 py-6 text-sm text-muted-foreground")
							.children(
								"No repositories granted. Change repository access on GitHub to grant Maple at least one.",
							),
		),
		removed.length > 0 &&
			Panel(h).children(
				PanelHeader(h, {
					content: Heading(h, {
						level: 3,
						variant: "subsection",
						className: hstackClass({ gap: "1.5" }),
					}).children(
						Icon(h, "CircleWarningIcon", { size: 16, className: "text-severity-warn" }),
						"Needs attention",
					),
				}),
				DividedList(h, { as: "ul", bordered: false }).children(
					...Arr.map(removed, (repo) => RemovedRow(h, model, repo)),
				),
				h.p.class("border-t px-4 py-2.5 text-xs text-muted-foreground").children(
					"Re-enable these in the",
					" ",
					TextLink(h, {
						href: "https://github.com/settings/installations",
						tone: "muted",
						weight: "medium",
						className: "inline underline",
					})
						.attrs({ target: "_blank", rel: "noreferrer" })
						.children("Maple GitHub App"),
					" ",
					"to resume syncing. Deleting removes their synced commits permanently.",
				),
			),
	]
}

// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { shortId } from "@maple/ui/lib/ids"
import { cn } from "@maple/ui/lib/utils"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { badgeVariants } from "@maple/views/ui/badge.styles"
import { copyableBadgeStyles } from "@maple/views/ui/copyable-badge.styles"
import { Effect, Option, Predicate, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { CommitDetail, CommitFailure, commitDetailKey, readCommitDetail } from "../../page/kit/commit-card"
import { RelativeTime } from "./RelativeTime"

// The commit SHA hover card's body (Effect UI), as `page/kit/commit-card` draws it: the commit
// (subject, body, author, repo, sha, age, provider link), its error message, or the skeleton while
// the lookup runs. `CommitCardBody` is the component that looks the commit up while the card is open.

export type CommitClock = Readonly<{ nowMs: number; timeZone: string }>

/** One commit's lookup, as the card reads it: a failure keeps its error tag (`describeError`). */
export class GetCommitDetail extends Query.Service<GetCommitDetail>()("maple/GetCommitDetail", {
	args: { orgId: Schema.String, sha: Schema.String },
	success: CommitDetail,
	error: CommitFailure,
	staleTime: "5 minutes",
}) {
	static readonly layer = this.toLayer(({ orgId, sha }) =>
		readCommitDetail(commitDetailKey(orgId, sha), sha).pipe(
			Effect.mapBoth({
				onSuccess: (commit) => ({
					provider: commit.provider,
					sha: commit.sha,
					message: commit.message,
					authorName: commit.authorName,
					authorLogin: commit.authorLogin,
					authorAvatarUrl: commit.authorAvatarUrl,
					committedAt: commit.committedAt,
					htmlUrl: commit.htmlUrl,
					repoFullName: commit.repoFullName,
				}),
				onFailure: (error): CommitFailure => ({
					tag:
						Predicate.hasProperty(error, "_tag") && typeof error._tag === "string"
							? error._tag
							: "",
				}),
			}),
		),
	)
}

/** `hrefFromOrigin`: an author or repo path on the commit URL's host. */
const hrefFromOrigin = (baseUrl: string, path: string): string | null =>
	URL.canParse(`/${path}`, baseUrl) ? new URL(`/${path}`, baseUrl).href : null

const ExternalText = <M>(h: Html.H<M>, href: string | null, className: string, text: string) =>
	href === null
		? h.span.class(className).children(text)
		: h.a
				.attrs({
					class: cn(
						"hover:text-foreground active:text-foreground hover:underline active:underline",
						className,
					),
					href,
					rel: "noreferrer noopener",
					target: "_blank",
				})
				.children(text)

/** The author's avatar, or their initials. */
export const CommitAvatar = <M>(h: Html.H<M>, url: string | null, name: string, isCompact = true) => {
	const size = isCompact ? "size-5" : "size-7"
	return url === null
		? h.div
				.class(
					cn(
						size,
						"flex shrink-0 items-center justify-center rounded-full bg-muted text-2xs font-medium uppercase text-muted-foreground",
					),
				)
				.children(Str.slice(0, 2)(name))
		: h.img.attrs({
				alt: "",
				class: cn(size, "shrink-0 rounded-full ring-1 ring-foreground/10"),
				loading: "lazy",
				referrerpolicy: "no-referrer",
				src: url,
			})
}

/** The author's avatar, linked to their profile when known. */
const Avatar = <M>(h: Html.H<M>, url: string | null, name: string, href: string | null) => {
	const inner = CommitAvatar(h, url, name, false)
	return href === null
		? inner
		: h.a
				.attrs({
					"aria-label": `${name}'s profile`,
					class: "shrink-0 rounded-full outline-none transition-opacity hover:opacity-80 active:opacity-80 focus-visible:ring-2 focus-visible:ring-foreground/30",
					href,
					rel: "noreferrer noopener",
					target: "_blank",
				})
				.children(inner)
}

/** The short sha as a copy badge (copies the full sha). */
const CopyableSha = <M>(h: Html.H<M>, sha: string, onCopy: M | undefined) => {
	const button = h.button
		.attrs({
			"aria-label": "Copy commit SHA",
			class: cn(badgeVariants({ variant: "muted", size: "sm" }), copyableBadgeStyles, "font-mono"),
			"data-base-ui-tooltip-trigger": "",
			"data-slot": "tooltip-trigger",
			type: "button",
		})
		.children(shortId(sha, "sha"))
	return onCopy === undefined ? button : button.on("click", onCopy)
}

/** Subject and body, author and repo, sha and age, the provider link. */
const Commit = <M>(h: Html.H<M>, commit: CommitDetail, clock: CommitClock, onCopy: M | undefined) => {
	const newline = Str.indexOf("\n")(commit.message)
	const title = Option.match(newline, {
		onNone: () => commit.message,
		onSome: (index) => Str.slice(0, index)(commit.message),
	})
	const body = Option.match(newline, {
		onNone: () => "",
		onSome: (index) => Str.trim(Str.slice(index + 1)(commit.message)),
	})
	const providerLabel = commit.provider === "github" ? "GitHub" : commit.provider
	const author = commit.authorLogin ?? commit.authorName ?? "Unknown author"
	const profileHref =
		commit.authorLogin === null ? null : hrefFromOrigin(commit.htmlUrl, commit.authorLogin)
	const repoHref = commit.repoFullName === "" ? null : hrefFromOrigin(commit.htmlUrl, commit.repoFullName)
	return h.div.class("flex flex-col divide-y divide-foreground/10").children(
		h.div
			.class("flex flex-col gap-1.5 p-3.5")
			.children(
				h.p
					.class(cn("font-medium leading-snug text-foreground", "line-clamp-2 text-sm"))
					.children(title),
				body === ""
					? null
					: h.p.class("line-clamp-4 whitespace-pre-line text-muted-foreground").children(body),
			),
		h.div
			.class("flex flex-col gap-2.5 p-3.5")
			.children(
				h.div
					.class("flex items-center gap-2.5")
					.children(
						Avatar(h, commit.authorAvatarUrl, author, profileHref),
						h.div
							.class("flex min-w-0 flex-col leading-tight")
							.children(
								ExternalText(h, profileHref, "truncate font-medium text-foreground", author),
								commit.repoFullName === ""
									? null
									: ExternalText(
											h,
											repoHref,
											"truncate text-muted-foreground",
											commit.repoFullName,
										),
							),
					),
				h.div
					.class("flex items-center justify-between gap-2 text-muted-foreground")
					.children(
						CopyableSha(h, commit.sha, onCopy),
						RelativeTime(h, { value: commit.committedAt, ...clock, className: "cursor-default" }),
					),
			),
		h.a
			.attrs({
				class: "flex items-center justify-center gap-1 font-medium text-primary hover:bg-surface-sunken active:bg-surface-sunken px-3.5 py-2.5",
				href: commit.htmlUrl,
				rel: "noreferrer noopener",
				target: "_blank",
			})
			.children("View on ", providerLabel, h.span.attr("aria-hidden", "true").children("↗")),
	)
}

const CommitSkeleton = <M>(h: Html.H<M>) =>
	h.div
		.class("flex flex-col gap-3 p-3.5")
		.children(
			Skeleton(h, { className: "h-4 w-11/12" }),
			h.div
				.class("flex items-center gap-2.5")
				.children(
					Skeleton(h, { className: "shrink-0 rounded-full size-7" }),
					h.div
						.class("flex flex-1 flex-col gap-1.5")
						.children(
							Skeleton(h, { className: "h-3 w-1/2" }),
							Skeleton(h, { className: "h-3 w-2/3" }),
						),
				),
			Skeleton(h, { className: "h-3 w-full" }),
		)

/** `describeError`: a graceful message, with a link into integrations where it helps. */
const describeError = (
	tag: string,
): Readonly<{ title: string; detail: string; action?: "connect" | "manage" }> =>
	Str.endsWith("VcsCommitShaInvalidError")(tag)
		? { title: "Non-standard commit reference", detail: "Not a resolvable git SHA." }
		: Str.endsWith("VcsCommitNotFoundError")(tag)
			? {
					title: "Commit not found",
					detail: "Maple has no record of this commit. Make sure its repository is connected and Maple still has access to it.",
					action: "manage",
				}
			: Str.endsWith("IntegrationsNotConnectedError")(tag)
				? {
						title: "No repository connected",
						detail: "Connect a repository so Maple can resolve commits to their author, message, and repo.",
						action: "connect",
					}
				: { title: "Couldn't load commit", detail: "Try again in a moment." }

const ACTION_CLASS =
	"mt-0.5 inline-flex w-fit items-center gap-1 font-medium text-primary hover:underline active:underline"

const CommitMessage = <M>(h: Html.H<M>, tag: string) => {
	const { title, detail, action } = describeError(tag)
	const link = (href: string, label: string) =>
		h.a
			.attrs({ class: ACTION_CLASS, href })
			.children(label, h.span.attr("aria-hidden", "true").children("→"))
	return h.div
		.class("flex flex-col gap-1.5 p-3.5")
		.children(
			h.p.class("font-medium text-foreground").children(title),
			h.p.class("text-muted-foreground").children(detail),
			action === "connect"
				? link("/sources/new?integration=github", "Connect a repository")
				: action === "manage"
					? link("/sources/new?integration=github", "Manage repository access")
					: null,
		)
}

/** The card, its error message, or the skeleton while the lookup runs. */
export const CommitDetailBody = <M>(
	h: Html.H<M>,
	result: AsyncResult.AsyncResult<CommitDetail, CommitFailure>,
	clock: CommitClock,
	onCopy?: (sha: string) => M,
) =>
	AsyncResult.isSuccess(result)
		? Commit(h, result.value, clock, onCopy?.(result.value.sha))
		: AsyncResult.isFailure(result)
			? CommitMessage(
					h,
					Option.match(AsyncResult.error(result), { onNone: () => "", onSome: (e) => e.tag }),
				)
			: CommitSkeleton(h)

export const CommitCardBodyProps = Schema.Struct({
	orgId: Schema.String,
	sha: Schema.String,
	nowMs: Schema.Number,
	timeZone: Schema.String,
})

export const CommitCardBodyEvents = UiSchema.TaggedEnum({ ClickedCopySha: { sha: Schema.String } })
export type CommitCardBodyEvents = typeof CommitCardBodyEvents.Type

const CommitCardBodyMessage = UiSchema.TaggedEnum({ ClickedCopySha: { sha: Schema.String } })

/**
 * The open card's body: looks `sha` up while mounted (every page reading the commit shares the
 * read), and reports a click on the copy badge. Mount it inside `HoverCardPortal`, keyed by the sha.
 */
export const CommitCardBody = Html.component({
	name: "CommitCardBody",
	props: CommitCardBodyProps,
	model: Schema.Struct({}),
	message: CommitCardBodyMessage,
	events: CommitCardBodyEvents,
	queries: {
		commit: {
			query: GetCommitDetail,
			args: ({ props }) => ({ orgId: props.orgId, sha: props.sha }),
		},
	},
}).make({
	init: () => ({}),
	update: {
		ClickedCopySha: ($, { sha }) => $.emit(CommitCardBodyEvents.ClickedCopySha({ sha })),
	},
	view: (h) =>
		CommitDetailBody(h, h.queries.commit, { nowMs: h.props.nowMs, timeZone: h.props.timeZone }, (sha) =>
			CommitCardBodyMessage.ClickedCopySha({ sha }),
		),
})

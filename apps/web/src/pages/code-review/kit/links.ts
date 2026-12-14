// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Authors and repositories anywhere in Code Review (Effect UI): avatars, labels, and links to their pull requests. */
import { HStack } from "@maple/views/kit/Stack"
import type { VcsRepositoryId } from "@maple/domain/http"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { AvatarFallback } from "@maple/views/kit/Display"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { String as Str } from "effect"
import { AppRoute, hrefOf } from "../../../route"

/** The URL's window params, as the filters read and write them. */
export type WindowSearch = Readonly<{
	startTime?: string | undefined
	endTime?: string | undefined
	timePreset?: string | undefined
}>

/** What a link keeps from the page it is on: the window, and the filter it does not replace. */
export type LinkScope = WindowSearch &
	Readonly<{ repo?: VcsRepositoryId | undefined; author?: string | undefined }>

const windowOf = (scope: LinkScope): WindowSearch => ({
	startTime: scope.startTime,
	endTime: scope.endTime,
	timePreset: scope.timePreset,
})

/** The Pull requests tab filtered to one author, still on the page's repository. */
export const authorHref = (login: string, scope: LinkScope = {}): string =>
	hrefOf(
		AppRoute.CodeReviewPullRequests({ search: { ...windowOf(scope), repo: scope.repo, author: login } }),
	)

/** The Pull requests tab filtered to one repository, still on the page's author. */
export const repositoryHref = (repo: VcsRepositoryId, scope: LinkScope = {}): string =>
	hrefOf(AppRoute.CodeReviewPullRequests({ search: { ...windowOf(scope), author: scope.author, repo } }))

/** A GitHub login's avatar, from GitHub's public `<login>.png` redirect; the initial while it loads. */
export const AuthorAvatar = <M>(h: Html.H<M>, login: string, className?: string) =>
	AvatarFallback(
		h,
		{
			size: "xs",
			className: cn("size-[18px]", className),
			imageUrl: `https://github.com/${encodeURIComponent(login)}.png?size=64`,
		},
		Str.toUpperCase(Str.slice(0, 1)(login)),
	)

/**
 * Avatar and login on one line, the way an author is shown everywhere in Code Review. `wrap` breaks
 * a long login instead of truncating it, for cards the pointer passes through (no title to hover).
 */
export const AuthorLabel = <M>(h: Html.H<M>, login: string, className?: string, wrap = false) =>
	HStack(h, { as: "span", inline: true, gap: "1.5", shrink: true, className }).children(
		AuthorAvatar(h, login),
		Typography(h, { truncate: !wrap, className: wrap ? "wrap-anywhere" : undefined })
			.attr("title", login)
			.children(login),
	)

export type LinkOptions = Readonly<{
	scope?: LinkScope | undefined
	/** On the link: width and type size. */
	size?: "xs" | "base" | undefined
	className?: string | undefined
}>

/** `AuthorLabel` as a link to the person's pull requests. */
export const AuthorLink = <M>(h: Html.H<M>, login: string, options: LinkOptions = {}) =>
	TextLink(h, {
		href: authorHref(login, options.scope),
		size: options.size,
		tone: "inherit",
		className: cn("min-w-0", options.className),
	}).children(AuthorLabel(h, login, "max-w-full"))

/**
 * A repository's label as a link to its pull requests; the label alone without an id (a name the
 * integration no longer lists), since the filter takes the id.
 */
export const RepositoryLink = <M>(
	h: Html.H<M>,
	repo: VcsRepositoryId | undefined,
	label: View.Content<M>,
	options: LinkOptions = {},
) =>
	repo === undefined
		? label
		: TextLink(h, {
				href: repositoryHref(repo, options.scope),
				tone: "inherit",
				className: cn("min-w-0", options.className),
			}).children(label)

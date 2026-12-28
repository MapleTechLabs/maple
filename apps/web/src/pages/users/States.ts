import type { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { highlightCode, isHighlighterReady } from "@maple/views/lib/highlight"
import { Array as Arr, Option, String as Str } from "effect"
import { IDENTIFY_USERS_PROMPT } from "../../kit/onboard-skill"
import { AgentPromptButton } from "../../kit/AgentPromptButton"
import { StatRail, StatRailItemSkeleton } from "../../kit/StatRail"

// The users pages' empty and loading states.

const IDENTIFY_EXAMPLE = Arr.join(
	[
		"// browser, after sign-in",
		"MapleBrowser.identify({",
		"  id: user.id,",
		"  email: user.email,     // optional",
		"  groupId: org.id,       // optional",
		"  groupName: org.name,   // optional",
		"})",
		"",
		"// backend auth middleware, on the root span",
		'span.setAttribute("user.id", user.id)',
	],
	"\n",
)

const ENTITIES: ReadonlyArray<readonly [RegExp, string]> = [
	[/&lt;/g, "<"],
	[/&gt;/g, ">"],
	[/&quot;/g, '"'],
	[/&#39;/g, "'"],
	[/&amp;/g, "&"],
]

const unescape = (text: string): string =>
	Arr.reduce(ENTITIES, text, (out, [entity, char]) => Str.replace(entity, char)(out))

const RUN = /<span style="([^"]*)">([^<]*)<\/span>|([^<]+)/g

/** `highlightCode`'s token spans as runs: their style and text, bare text between them unstyled. */
const highlightedRuns = (
	code: string,
	lang: string,
): ReadonlyArray<Readonly<{ style: string | null; text: string }>> =>
	Arr.map(Arr.fromIterable(Str.matchAll(RUN)(highlightCode(code, lang))), (match) => ({
		style: Option.getOrNull(Option.fromNullishOr(match[1])),
		text: unescape(match[2] ?? match[3] ?? ""),
	}))

/**
 * The two lines that make a user: `identify()` in the browser, `user.id` on a backend span. The
 * spans are `highlightCode`'s own; plain text until the highlighter loads (the page reads
 * `LoadHighlighter`, so it draws again in colour), never its pending marker, which the highlighter
 * would rewrite in place under Effect UI.
 */
const IdentifyExample = <M>(h: Html.H<M>) =>
	h.pre
		.class(
			"w-full max-w-lg overflow-x-auto rounded-md border border-border bg-card px-4 py-3 text-left text-2xs leading-5",
		)
		.children(
			h.code.children(
				isHighlighterReady()
					? Arr.map(highlightedRuns(IDENTIFY_EXAMPLE, "ts"), (run) =>
							run.style === null
								? run.text
								: h.span.attr("style", run.style).children(run.text),
						)
					: IDENTIFY_EXAMPLE,
			),
		)

/** An overview with nothing to count while the People tab lists somebody, seen only in replays. */
export const NoActivityState = <M>(h: Html.H<M>, options: Readonly<{ peopleHref: string }>) =>
	h.div
		.class("border-t border-border px-(--page-gutter) py-14")
		.children(
			Empty(h).children(
				EmptyHeader(h).children(
					EmptyMedia(h, { variant: "icon" }).children(Icon(h, "UsersIcon")),
					EmptyTitle(h).children("No activity to chart in this window"),
					EmptyDescription(h).children(
						"These numbers count people whose id is on a trace, a log or a product event. Session replays alone put someone on the People tab, not here.",
					),
				),
				EmptyContent(h).children(
					TextLink(h, { href: options.peopleHref, size: "sm" }).children("Open People"),
				),
			),
		)

/** `/users` before any signal carries a user id: the integration on-ramp, never demo data. */
export const NoUsersState = <M>(
	h: Html.H<M>,
	options: Readonly<{ docsHref: string; onWidenRange?: M | undefined }>,
) =>
	h.div.class("border-t border-border px-(--page-gutter) py-14").children(
		Empty(h).children(
			EmptyHeader(h).children(
				EmptyMedia(h, { variant: "icon" }).children(Icon(h, "UsersIcon")),
				EmptyTitle(h).children("No identified users in this window"),
				EmptyDescription(h).children(
					"Nothing in this window carries a user id. If your SDKs don't identify users yet, add one where you know who is signed in, and every session, trace, log, error and event from that person lands on one page.",
				),
			),
			EmptyContent(h).children(
				h.div
					.class("w-full max-w-lg")
					.children(AgentPromptButton(h, { props: { prompt: IDENTIFY_USERS_PROMPT } })),
				Typography(h, { size: "xs", tone: "subtle", as: "div" }).children("or add it by hand"),
				IdentifyExample(h),
				HStack(h, { gap: "4", wrap: true, justify: "center" }).children(
					options.onWidenRange !== undefined &&
						Button(h, { size: "sm", variant: "outline" }, ["Show the last 30 days"]).on(
							"click",
							options.onWidenRange,
						),
					TextLink(h, {
						href: options.docsHref,
						tone: "muted",
						size: "sm",
						className: "gap-1.5 underline-offset-4",
					})
						.attrs({ target: "_blank", rel: "noopener noreferrer" })
						.children("How to identify users", Icon(h, "ExternalLinkIcon", { size: 12 })),
				),
			),
		),
	)

/** The directory while its first read is out. */
export const UsersLoading = <M>(h: Html.H<M>) =>
	VStack(h, { gap: "3", className: "px-(--page-gutter) pt-4" }).children(
		Skeleton(h, { className: "h-20" }),
		Skeleton(h, { className: "h-8 max-w-sm" }),
		Arr.makeBy(8, () => Skeleton(h, { className: "h-11" })),
	)

/** One user's page while the profile read is out: the stats strip, then the tab's rows. */
export const UserDetailLoading = <M>(h: Html.H<M>) =>
	VStack(h).children(
		StatRail(h, { columns: 5, isFlush: true, isOnPageGutter: true, isBusy: true }).children(
			Arr.makeBy(5, () => StatRailItemSkeleton(h)),
		),
		h.div.class("px-(--page-gutter) py-5").children(UserRowsLoading(h)),
	)

/** A tab's rows while their read is out. */
export const UserRowsLoading = <M>(h: Html.H<M>) =>
	VStack(h, { gap: "2" }).children(Arr.makeBy(6, () => Skeleton(h, { className: "h-9" })))

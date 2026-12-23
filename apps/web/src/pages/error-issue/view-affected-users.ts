import type { ErrorIssueAffectedUsersResponse } from "@maple/domain/http"
import { EMPTY_VALUE, formatNumber, formatPercent } from "@maple/ui/lib/format"
import { Number as Num, Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppRoute, hrefOf } from "../../route"
import { DEFAULT_PRESET, type Search } from "./issue-data"
import type { IssueMessage } from "./messages"
import type { IssueView } from "./view-context"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { DetailRailField, DetailRailGroup, DetailRailRow } from "@maple/views/kit/DetailRail"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<IssueMessage>

const USERS_SHOWN = 5

/** Hits that named a user over all hits, 0 to 1; `null` with no hits in the window. */
export const coverageOf = (response: Pick<ErrorIssueAffectedUsersResponse, "hits" | "hitsWithUser">) =>
	response.hits === 0
		? null
		: Num.ReducerMin.combine(1, Num.divideUnsafe(response.hitsWithUser, response.hits))

const muted = (h: H, text: string) => Typography(h, { size: "xs", tone: "muted" }).children(text)

/** A user's page over the issue page's window. */
export const affectedUserHref = (userId: string, search: Search): string =>
	hrefOf(
		AppRoute.UserDetail({
			userId,
			search: {
				startTime: search.startTime,
				endTime: search.endTime,
				// Named even when it is this page's default: the user page's own is a week.
				timePreset:
					search.timePreset ?? (search.startTime === undefined ? DEFAULT_PRESET : undefined),
			},
		}),
	)

const userList = (h: H, users: ErrorIssueAffectedUsersResponse["users"], search: Search) =>
	VStack(h, { gap: "0.5", align: "stretch", shrink: true, as: "ul", className: "w-full" }).children(
		Arr.map(users.slice(0, USERS_SHOWN), (user) =>
			HStack(h, { gap: "3", align: "baseline", justify: "between", shrink: true, as: "li" }).children(
				TextLink(h, {
					href: affectedUserHref(user.userId, search),
					isMono: true,
					className: "min-w-0",
				})
					.attr("title", user.userId)
					.children(
						Typography(h, {
							size: "xs",
							mono: true,
							truncate: true,
							as: "span",
							className: "min-w-0",
						}).children(user.userId),
					),
				Typography(h, { size: "2xs", tone: "muted", numeric: true, className: "shrink-0" }).children(
					formatNumber(user.hits),
				),
			),
		),
	)

const attributedRows = (
	h: H,
	response: ErrorIssueAffectedUsersResponse,
	search: Search,
): ReadonlyArray<View.Content<IssueMessage>> => {
	const coverage = coverageOf(response)
	return [
		DetailRailRow(h, { label: "Users", hint: "in this window" }).children(
			Typography(h, { size: "sm", tone: "foreground", numeric: true }).children(
				formatNumber(response.affectedUsers),
			),
		),
		DetailRailRow(h, {
			label: "Coverage",
			title: `${formatNumber(response.hitsWithUser)} of ${formatNumber(response.hits)} hits named a user`,
		}).children(
			Typography(h, { size: "sm", tone: "foreground", numeric: true }).children(
				coverage === null ? EMPTY_VALUE : `${formatPercent(coverage)} of hits`,
			),
		),
		...(response.users.length > 0
			? [DetailRailField(h, { label: "Most hit" }).children(userList(h, response.users, search))]
			: []),
		Typography(h, { size: "2xs", tone: "muted" }).children(
			"Errors recorded before user tracking carry no user.",
		),
	]
}

export const AffectedUsersGroup = (h: H, view: IssueView) =>
	DetailRailGroup(h, "Affected users").children(
		AsyncResult.isSuccess(view.reads.affectedUsers)
			? view.reads.affectedUsers.value.attributed
				? attributedRows(h, view.reads.affectedUsers.value, view.search)
				: [muted(h, "This warehouse's errors carry no user id yet.")]
			: AsyncResult.isFailure(view.reads.affectedUsers)
				? [muted(h, "Couldn't load the users this issue hit.")]
				: // Loading, not empty: a dash would read as "nobody".
					[DetailRailRow(h, { label: "Users" }).children(Skeleton(h, { className: "h-4 w-10" }))],
	)

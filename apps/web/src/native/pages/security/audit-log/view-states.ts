// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The audit log's quiet states (Effect UI): refused, nothing recorded yet, and the footnote under the list. */
import * as Policy from "@maple/domain/policy"
import type { Html } from "@effect/ui/html"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { emptyFrameClass } from "@maple/views/ui/empty.helpers"
import { AppRoute, hrefOf } from "../../../../route"

/** Not an org admin: the page says who can read the log. */
export const AdminsOnly = <M>(h: Html.H<M>) =>
	Empty(h, emptyFrameClass("dashed")).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "LockIcon")),
			EmptyTitle(h).children(Policy.denialFor("audit_log:read").message),
			EmptyDescription(h).children("It records who did what, with their email and IP address."),
		),
	)

/** Nothing recorded yet: what will show up, so the first change is not a surprise. */
export const NoEvents = <M>(h: Html.H<M>) =>
	Empty(h, "py-14").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "HistoryIcon")),
			EmptyTitle(h).children("No audit events yet"),
			EmptyDescription(h).children(
				"Changes made in Maple, and requests it refused, appear here as they happen. Platforms you connect above add their own audit events.",
			),
		),
	)

/** Allowed reads are not here, and a reader should not take their absence for "nobody read". */
export const Footnote = <M>(h: Html.H<M>) =>
	Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
		"Allowed reads, tool calls and SQL runs are not listed here. They are in ",
		TextLink(h, {
			tone: "muted",
			className: "underline",
			href: hrefOf(AppRoute.Settings({ search: { tab: "audit-log", kind: "access" } })),
		}).children("Settings, Audit log, Data access"),
		".",
	)

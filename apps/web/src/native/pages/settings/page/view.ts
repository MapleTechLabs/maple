// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The `/settings` frame: the nav rail, the header, the page note and the locked or empty states. */
import type { Html } from "@effect/ui/html"
import { Alert, AlertDescription } from "@maple/views/kit/Alert"
import { LinkButton } from "@maple/views/kit/Button"
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyMessage,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { AppRoute, hrefOf } from "../../../../route"
import { INLINE_LINK_CLASS } from "../../../kit/SettingsSection"
import type { PageNote } from "./state"

const PLANS_HREF = hrefOf(AppRoute.Settings({ search: { tab: "billing" } }))

export const LoadingBody = <M>(h: Html.H<M>) =>
	h.div.class("space-y-3").children(Skeleton(h, { className: "h-40 w-full" }))

/** Holds the header row while the session resolves, so the content does not jump down. */
export const LoadingTitle = <M>(h: Html.H<M>) => Skeleton(h, { className: "h-8 w-40" })

export const NoSettings = <M>(h: Html.H<M>) =>
	EmptyMessage(h).children("No settings are available for the current account")

/** The Data platform tab for an admin without the add-on: what it does and where to get it. */
export const LockedDataPlatform = <M>(h: Html.H<M>) =>
	Empty(h).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "LockIcon")),
			EmptyTitle(h).children("Needs the Bring your own cloud add-on"),
			EmptyDescription(h).children(
				"Store this organization's telemetry in a ClickHouse you run, with Maple querying it in place.",
			),
		),
		EmptyContent(h).children(LinkButton(h, { size: "sm", href: PLANS_HREF }, ["See plans"])),
	)

/** A denied deep link or an unconfirmed role, said once atop the tab. */
export const PageNoteAlert = <M>(h: Html.H<M>, note: PageNote) =>
	Alert(h, { size: "sm", role: "status", className: "mb-6" }).children(
		Icon(h, "LockIcon"),
		// One paragraph, so the link runs on after the sentence instead of stacking.
		AlertDescription(h).children(
			h.p.children(
				note.reason,
				note.linksToPlans && " ",
				note.linksToPlans &&
					h.a.attrs({ href: PLANS_HREF, class: INLINE_LINK_CLASS }).children("See plans"),
			),
		),
	)

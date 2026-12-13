// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The code audit's marks and states (Effect UI), as the rest of `page/security/kit/parts`. */
import type { SecurityAuditRunStatus } from "@maple/domain/security-audit"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Badge } from "@maple/views/kit/Display"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { emptyFrameClass } from "@maple/views/kit/empty.helpers"
import type { IconName } from "@maple/views/kit/icon.helpers"
import { Number as Num, Option, String as Str } from "effect"
import { type Gate, runLabelOf, runToneOf } from "./format"
import { denialReason } from "../../../kit/session-grants"

type RunState = Readonly<{ status: SecurityAuditRunStatus; incompleteReason: string | null }>

export const RunStatusBadge = <M>(h: Html.H<M>, run: RunState, detail?: string) => {
	const tone = runToneOf(run)
	return Badge(h, { variant: tone === "neutral" ? "muted" : tone }).children(
		detail === undefined ? runLabelOf(run) : `${runLabelOf(run)} · ${detail}`,
	)
}

/** The page's icon tile, as the empty state draws one. */
export const IconTile = <M>(h: Html.H<M>, name: IconName) =>
	HStack(h, {
		align: "center",
		justify: "center",
		as: "span",
		className: "size-8 shrink-0 rounded-md border bg-card text-foreground",
	})
		.attr("aria-hidden", "true")
		.children(Icon(h, name, { size: 16 }))

const GATE_COPY = {
	disabled: {
		icon: "ShieldIcon",
		title: "Security audits are not enabled for this organization",
		description:
			"Security Center is in beta and rolling out by organization. Nothing is audited until it is enabled here.",
	},
	forbidden: {
		icon: "LockIcon",
		title: "Your role can't open Security",
		description: `Findings can describe how to exploit your code, so Security needs its own permission. ${denialReason("security:manage")}`,
	},
} satisfies Record<Gate, { icon: IconName; title: string; description: string }>

/** A 403 as a quiet state: the org is not in the audit rollout, or the reader's role lacks `security:manage`. */
export const GateState = <M>(h: Html.H<M>, gate: Gate, className?: string) => {
	const copy = GATE_COPY[gate]
	return Empty(h, emptyFrameClass("dashed", className)).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, copy.icon)),
			EmptyTitle(h).children(copy.title),
			EmptyDescription(h).children(copy.description),
		),
	)
}

/** `owner/` recedes so the repository name carries the row. */
export const RepositoryName = <M>(h: Html.H<M>, fullName: string, className?: string) => {
	const name = Option.match(Str.indexOf("/")(fullName), {
		onNone: () => 0,
		onSome: (slash) => Num.increment(slash),
	})
	return h.span
		.attrs({ class: cn("truncate", className), title: fullName })
		.children(
			Typography(h, { tone: "muted" }).children(Str.slice(0, name)(fullName)),
			Str.slice(name)(fullName),
		)
}

export const MetaItem = <M>(
	h: Html.H<M>,
	name: IconName | null,
	children: ReadonlyArray<View.Content<M> | string>,
) =>
	HStack(h, { gap: "1.5", align: "center", shrink: true, inline: true, as: "span" }).children(
		...(name === null ? [] : [Icon(h, name, { size: 14, className: "text-muted-foreground" })]),
		...children,
	)

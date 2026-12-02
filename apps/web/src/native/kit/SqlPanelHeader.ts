// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The raw SQL panel's header bar (Effect UI), as `page/kit/query-builder/sql-panel`: collapse, `sql`, the issue. */
import type { RawSqlIssue } from "@maple/domain/raw-sql"
import type { Html } from "@effect/ui/html"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography.helpers"

export { SQL_MACRO_HINTS } from "../../page/kit/query-builder/sql-panel"

export const SqlPanelHeader = <M>(
	h: Html.H<M>,
	options: Readonly<{ isCollapsed: boolean; issue: RawSqlIssue | null; toggled: M }>,
) =>
	HStack(h, { gap: "2", className: "px-3 py-2 bg-surface-sunken" }).children(
		IconButton(
			h,
			{
				size: "icon-xs",
				label: options.isCollapsed ? "Expand SQL" : "Collapse SQL",
				hasTooltip: false,
				className: typographyClass({ tone: "muted", hoverTone: "foreground" }),
			},
			[Icon(h, options.isCollapsed ? "ChevronRightIcon" : "ChevronDownIcon")],
		).on("click", options.toggled),
		Badge(h, {
			variant: "outline",
			className: "font-mono text-2xs text-primary-foreground border-0 shrink-0 bg-primary/80",
		}).children("sql"),
		Typography(h, { size: "2xs", tone: "muted" }).children("ClickHouse"),
		h.div.class("flex-1"),
		options.issue !== null &&
			!options.isCollapsed &&
			h.span
				.attrs({ class: cn("text-2xs", TONE_TEXT.crit), title: options.issue.message })
				.children(
					options.issue.code === "MissingOrgFilter"
						? "Missing $__orgFilter"
						: options.issue.message,
				),
	)

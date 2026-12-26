import { formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import type { PersonCardPerson } from "./person-avatar.helpers"
import { encodeTooltipRows, SCOPE_ATTRIBUTE, type TriggerOptions } from "./tooltip-host.helpers"
import { Option } from "effect"

// The app tooltip's trigger attributes (`../ui/tooltip-host`) as a record for `.attrs(...)`:
// `h.span.attrs(tooltipTrigger("Copy"))`. An `undefined` value draws no attribute.

export { ROW_LINK_ATTRIBUTE, type TooltipRow, type TriggerOptions } from "./tooltip-host.helpers"

export type TriggerAttributes = Readonly<Record<string, string | undefined>>

/** `<TooltipTrigger>` + `<TooltipPopup>{content}</TooltipPopup>`. */
export const tooltipTrigger = (content: string, options: TriggerOptions = {}): TriggerAttributes => ({
	"data-tooltip": content,
	"data-tooltip-layout": options.layout,
	"data-tooltip-side": options.side,
	"data-tooltip-overflow": options.isOverflowOnly === true ? "" : undefined,
	"data-tooltip-title": options.title,
	"data-tooltip-icon": options.icon,
	"data-tooltip-tone": options.tone,
	"data-tooltip-rows":
		options.rows === undefined || options.rows.length === 0 ? undefined : encodeTooltipRows(options.rows),
	"data-tooltip-footer": options.footer,
	"data-tooltip-group": options.isGrouped === true ? "" : undefined,
})

/** A row whose one trigger opens wherever the row is hovered, not only on the value itself. */
export const tooltipScope = { [SCOPE_ATTRIBUTE]: "" } as const satisfies TriggerAttributes

/** A trigger that opens the timezone card for this instant; `data-tooltip` keeps a plain reading. */
export const timestampTrigger = (
	options: Readonly<{ epochMs: number; timeZone: string; nowMs?: number | undefined }>,
): TriggerAttributes => ({
	"data-tooltip": formatTimestampInTimezone(options.epochMs, {
		timeZone: options.timeZone,
		withYear: true,
	}),
	"data-tooltip-instant": String(options.epochMs),
	"data-tooltip-zone": options.timeZone,
	"data-tooltip-now": Option.getOrUndefined(Option.map(Option.fromUndefinedOr(options.nowMs), String)),
})

/** A trigger that opens the person card; `data-tooltip` keeps the name as the text fallback. */
export const personTrigger = (person: PersonCardPerson): TriggerAttributes => ({
	"data-tooltip": person.name,
	"data-tooltip-person": person.name,
	"data-tooltip-person-image": person.imageUrl,
	"data-tooltip-person-detail": person.detail,
})

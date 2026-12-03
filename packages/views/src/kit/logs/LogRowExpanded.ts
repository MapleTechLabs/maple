// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { getSeverityColor } from "@maple/ui/lib/severity"
import { stripAnsi } from "@maple/ui/lib/strip-ansi"
import { Array as Arr, Option, String as Str } from "effect"
import { capForDisplay, prettyJson } from "../../lib/display-text"
import type { CopyStatus } from "../../ui/copy-button.helpers"
import type { LogRecord } from "../../ui/logs/log-row-view"
import { AttributesPanel, type AttributesPanelEvents } from "../attributes/AttributesPanel"
import { CopyButtonView } from "../CopyButton"
import { Icon } from "../Icon"
import { styleText } from "../style-text"
import { HighlightedText } from "./Highlight"
import { TruncationNote } from "./LogMessage"

// An expanded log row (Effect UI), as `../../ui/logs/log-row-expanded`: the full body on a
// severity-coloured edge, Details and JSON actions, then every attribute in its own panel.

export { buildLogJsonPayload } from "../../ui/logs/log-row-expanded.helpers"

/** Stack frames (`at …`, `File "…"`) read as context under the message line. */
const FRAME = /^\s+(at |File "|from )/

export type ExpandedEvents<M> = Readonly<{
	clickedDetails: M
	clickedCopyJson: M
	/** The attributes panel's Filter / Exclude. */
	toPanelEvent: (event: AttributesPanelEvents) => M
}>

export type ExpandedOptions = Readonly<{
	/** The attributes panel's id; it keys the panel's instance too. */
	panelId: string
	highlight: string | undefined
	jsonStatus: CopyStatus
	canFilter: boolean
}>

export const LogRowExpanded = <M>(
	h: Html.H<M>,
	log: LogRecord,
	options: ExpandedOptions,
	events: ExpandedEvents<M>,
) => {
	const body = stripAnsi(log.body)
	const formatted = Option.getOrElse(prettyJson(body), () => body)
	const { shown, omitted } = capForDisplay(formatted)
	const lines = Str.split("\n")(shown)
	return h.div.class("border-t border-border-subtle bg-surface-faint px-3 py-3 pl-9 font-mono").children(
		h.div.class("max-h-[60vh] space-y-3 overflow-auto").children(
			h.div
				.class("relative rounded-md border border-border-subtle bg-surface-well py-2 pl-3 pr-24")
				.children(
					h.span.attrs({
						"aria-hidden": "true",
						class: "absolute inset-y-1.5 left-0 w-0.5 rounded-full",
						style: styleText({ "background-color": getSeverityColor(log.severityText) }),
					}),
					h.div.class("absolute right-1.5 top-1.5 flex items-center gap-2").children(
						h.button
							.attrs({
								type: "button",
								class: "flex cursor-pointer items-center gap-1 text-3xs text-muted-foreground hover:text-foreground active:text-foreground",
							})
							.on("click", events.clickedDetails)
							.children(Icon(h, "ExternalLinkIcon", { size: 10 }), "Details"),
						CopyButtonView(h, {
							status: options.jsonStatus,
							label: "Log JSON",
							idleLabel: "JSON",
							iconSize: 10,
							className: "h-5 px-1.5 text-3xs",
						}).on("click", events.clickedCopyJson),
					),
					h.pre
						.class("whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground")
						.children(
							Arr.map(lines, (line, index) =>
								h.span
									.attr("class", FRAME.test(line) ? "text-muted-foreground" : undefined)
									.children(
										...HighlightedText(h, line, options.highlight),
										index < lines.length - 1 ? "\n" : false,
									),
							),
						),
					omitted !== 0 && TruncationNote(h, shown.length, formatted.length),
				),
			AttributesPanel(h, {
				key: options.panelId,
				props: {
					id: options.panelId,
					logAttributes: log.logAttributes,
					resourceAttributes: log.resourceAttributes,
					canFilter: options.canFilter,
				},
				onEmit: events.toPanelEvent,
			}),
		),
	)
}

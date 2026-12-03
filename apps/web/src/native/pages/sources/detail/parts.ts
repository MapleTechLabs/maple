// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Small pieces the source page's header, overview and settings share. */
import type { Html } from "@effect/ui/html"
import type { V2Source } from "@maple/domain/http/v2"
import { formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import { Timestamp } from "@maple/views/kit/Timestamp"

/** "Paused until Oct 17, 15:42", or "Paused until resumed", as `page/sources/kit/shared`'s `pausedLabel`. */
export const PausedLabel = <M>(h: Html.H<M>, source: V2Source, timeZone: string) =>
	source.paused_until === null
		? ["Paused until resumed"]
		: [
				"Paused until ",
				Timestamp(h, {
					value: source.paused_until,
					timeZone,
					label: formatTimestampInTimezone(source.paused_until, { timeZone, style: "range" }),
				}),
			]

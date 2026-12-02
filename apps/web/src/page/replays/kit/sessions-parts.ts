import type { Html, HtmlBuilder } from "foldkit/html"
import { badge } from "@maple/views/ui/display"
import { statusDot } from "@maple/views/ui/status-dot"

// The replay header's live pill, until the detail page is native.

export const livePill = <M>(h: HtmlBuilder<M>, isCompact: boolean): Html =>
	badge(
		h,
		{
			variant: "ok",
			pill: true,
			size: isCompact ? "xs" : "default",
			caps: isCompact,
			className: isCompact ? undefined : "gap-1.5",
		},
		[statusDot(h, { tone: "ok" }), isCompact ? "LIVE" : "Live"],
	)

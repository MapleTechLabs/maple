// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { WEB_ANALYTICS_UNSET } from "@maple/domain/query-engine"
import { cn } from "@maple/ui/lib/utils"
import { browserIconFor, deviceIconFor } from "../../../page/replays/kit/sessions-parts"
import { isHostLike } from "../../../page/kit/analytics-filter-rail"
import { Favicon } from "../../kit/AnalyticsFilterRail"
import { AnalyticsMessage as Message, type FilterKey } from "./messages"
import type { Model } from "./Parts"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Icon } from "@maple/views/kit/Icon"

type H = Html.H<Message>

const ICON_BOX = "size-4 shrink-0"

/** The site's icon, or its reserved box once the image failed. */
export const favicon = (h: H, model: Model, host: string, className?: string) =>
	Favicon(
		h,
		{ failed: model.failedFavicons, onFailed: (failed) => Message.FailedFavicon({ host: failed }) },
		host,
		className,
	)

const ICON_KEYS: ReadonlyArray<FilterKey> = ["referrerHost", "host", "utmSource", "browserName", "deviceType"]

export const dimensionHasIcons = (key: FilterKey): boolean => ICON_KEYS.includes(key)

export const analyticsRowIcon = (
	h: H,
	model: Model,
	key: FilterKey,
	name: string,
): View.Content<Message> | undefined => {
	switch (key) {
		case "referrerHost":
			return name === WEB_ANALYTICS_UNSET
				? Icon(h, "ArrowThroughLineRightIcon", { className: cn(ICON_BOX, "text-foreground") })
				: favicon(h, model, name)
		case "host":
			return favicon(h, model, name)
		case "utmSource":
			return isHostLike(name) ? favicon(h, model, name) : undefined
		case "browserName":
			return Icon(h, browserIconFor(name), { className: ICON_BOX })
		case "deviceType":
			return Icon(h, deviceIconFor(name), { className: cn(ICON_BOX, "text-muted-foreground") })
		default:
			return undefined
	}
}

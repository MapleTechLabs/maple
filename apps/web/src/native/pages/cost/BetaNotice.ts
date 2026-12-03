// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Icon } from "@maple/views/kit/Icon"

/** The Cloud cost pages' note that the beta is free, above each page's body. */
export const BetaNotice = <M>(h: Html.H<M>) =>
	Alert(h, { variant: "info", size: "sm", role: "status" }).children(
		Icon(h, "TagIcon"),
		AlertTitle(h).children("Free during the beta"),
		AlertDescription(h).children(
			"Cloud cost is free while it is in beta. We will tell you before that changes.",
		),
	)

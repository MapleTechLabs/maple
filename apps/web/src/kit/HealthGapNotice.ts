import type { Html } from "effect/ui/html"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"

/** The warning above a health summary computed without its alerts, which failed to load. */
export const HealthGapNotice = <M>(h: Html.H<M>, className?: string) =>
	Alert(h, { variant: "warn", size: "sm", role: "status", className }).children(
		AlertTitle(h).children("Couldn't load alert status"),
		AlertDescription(h).children("Service health is not known. Every service reads as healthy."),
	)

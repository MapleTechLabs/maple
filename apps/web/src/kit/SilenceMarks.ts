// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { V2AlertSilence } from "@maple/domain/http/v2"
import type { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { Typography } from "@maple/views/kit/Typography"
import { endsAtMs, formatSilenceTime } from "../pages/alerts/model/shared/silences"

// What the alerts pages show of silences (Effect UI), as `page/alerts/shared/silence-view`.

/** "Silenced until 15:00": the silence holding back a rule's or an incident's notifications. */
export const SilenceBadge = <M>(
	h: Html.H<M>,
	silence: V2AlertSilence,
	nowMs: number,
	timeZone: string,
	/** Names the one group silenced when the rule as a whole is not ("checkout silenced until"). */
	group: string | null = null,
) =>
	Badge(h, { variant: "outline" })
		.attr("title", silence.reason)
		.children(
			Icon(h, "BellSlashIcon"),
			`${group === null ? "Silenced" : `${group} silenced`} until ${formatSilenceTime(endsAtMs(silence), nowMs, timeZone)}`,
		)

/** Shown in place of the badge when the silences could not be read, so "no badge" never reads as "not silenced". */
export const SilenceCheckFailed = <M>(h: Html.H<M>) =>
	Typography(h, { size: "xs", tone: "muted" }).children("Couldn't check silences")

/** The header's "Silence" action, which opens the silence dialog scoped to the page's rule or incident. */
export const SilenceButton = <M>(h: Html.H<M>, onClick: M, isDisabled = false) =>
	Button(h, { variant: "outline", size: "sm", isDisabled }, [Icon(h, "BellSlashIcon"), "Silence"]).on(
		"click",
		onClick,
	)

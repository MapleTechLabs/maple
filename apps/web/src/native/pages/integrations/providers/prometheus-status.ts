/** A scrape target's scheduled status and auth labels, as `page/integrations/view-prometheus` draws them. */
import type { ScrapeAuthType } from "@maple/domain/http"
import type { V2ScrapeTarget, V2ScrapeTargetCheck } from "@maple/domain/http/v2"
import type { Tone } from "@maple/ui/lib/tone"
import { Array as Arr, Option, Record as Rec, Schema } from "effect"

export const AUTH_TYPE_LABELS = {
	none: "None",
	bearer: "Bearer token",
	basic: "Basic auth",
	token: "Service Token",
	planetscale_oauth: "PlanetScale OAuth",
	supabase_oauth: "Supabase OAuth",
} satisfies { readonly [K in ScrapeAuthType]: string }

export type ScheduledStatus = Readonly<{
	label: string
	detail: string
	/** The instant `detail` leads into: `Scheduled 3m ago`. */
	detailAt?: string
	tone: Tone
}>

export const statusFromRollup = (target: V2ScrapeTarget): ScheduledStatus => {
	if (!target.enabled) return { label: "Disabled", detail: "Collector skips this target", tone: "neutral" }
	if (target.last_scrape_error !== null)
		return {
			label: "Down",
			...(target.last_scrape_at === null
				? { detail: "No successful scheduled scrape" }
				: { detail: "Last success", detailAt: target.last_scrape_at }),
			tone: "crit",
		}
	if (target.last_scrape_at === null)
		return { label: "No checks", detail: "No scheduled scrape observed", tone: "warn" }
	return { label: "Up", detail: "Scheduled", detailAt: target.last_scrape_at, tone: "ok" }
}

/** The scheduled status from the checks (only its label and tone are drawn). */
export const statusFromChecks = (
	target: V2ScrapeTarget,
	latest: V2ScrapeTargetCheck | null,
	isLoading: boolean,
	isUnavailable: boolean,
): ScheduledStatus => {
	if (!target.enabled) return { label: "Disabled", detail: "", tone: "neutral" }
	if (isLoading) return { label: "Checking", detail: "", tone: "neutral" }
	if (isUnavailable) return { label: "Unavailable", detail: "", tone: "neutral" }
	if (latest === null) return { label: "No checks", detail: "", tone: "warn" }
	return latest.success
		? { label: "Up", detail: "", tone: "ok" }
		: { label: "Down", detail: "", tone: "crit" }
}

export const toneBadge = (tone: Tone) => (tone === "neutral" ? "outline" : tone)

const decodeLabels = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
)
const isString = Schema.is(Schema.String)

/** The string labels of `labels_json`, an empty list when it does not parse. */
export const labelEntries = (labelsJson: string | null): ReadonlyArray<readonly [string, string]> => {
	if (labelsJson === null || labelsJson === "") return []
	return Option.match(decodeLabels(labelsJson), {
		onNone: () => [],
		onSome: (parsed) =>
			Arr.flatMap(Rec.toEntries(parsed), ([key, value]) =>
				isString(value) ? [[key, value] as const] : [],
			),
	})
}

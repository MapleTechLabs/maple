import type { V2Investigation } from "@maple/domain/http/v2"
import type { Tone } from "@maple/ui/lib/tone"
import type { IconName } from "@maple/views/kit/icon.helpers"

// An investigation's state reads the same on the investigations pages and on the error it explains.

export type InvestigationStatus = V2Investigation["status"]

/** Each investigation state's word, status colour and mark. */
export const INVESTIGATION_STATUS = {
	investigating: { label: "Investigating", tone: "live", icon: "SparkleIcon" },
	diagnosed: { label: "Diagnosed", tone: "ok", icon: "MagnifierCheckIcon" },
	inconclusive: { label: "Inconclusive", tone: "warn", icon: "CircleQuestionIcon" },
	failed: { label: "Failed", tone: "crit", icon: "CircleXmarkIcon" },
	resolved: { label: "Resolved", tone: "done", icon: "CircleCheckIcon" },
} as const satisfies Record<
	InvestigationStatus,
	Readonly<{ label: string; tone: Exclude<Tone, "info" | "neutral">; icon: IconName }>
>

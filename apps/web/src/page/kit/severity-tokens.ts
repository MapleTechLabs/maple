// Canonical severity/status → Tailwind class maps for the infrastructure UI.
// Keyed by the shared `SeverityLevel` / `HostStatus` unions from `./format`, so
// the severity palette lives in one place instead of being re-encoded per file.

import { TONE_COLOR, TONE_FILL, TONE_TEXT, type Tone } from "@maple/ui/lib/tone"

import type { HostStatus, SeverityLevel } from "../../native/pages/infra/kit/format"

export type { Tone }

/** KPI value text tone (stat-rail, detail headers). */
export const VALUE_TONE: Record<Tone, string> = {
	neutral: "text-foreground",
	ok: "text-foreground",
	warn: TONE_TEXT.warn,
	crit: TONE_TEXT.crit,
	info: TONE_TEXT.info,
	done: TONE_TEXT.done,
	live: TONE_TEXT.live,
} satisfies Record<Tone, string>

/** Sparkline fill — a raw CSS var string (consumed as an SVG `fill`, not a class). */
export const SPARK_COLOR: Record<Tone, string> = {
	neutral: "var(--primary)",
	ok: TONE_COLOR.ok,
	warn: TONE_COLOR.warn,
	crit: TONE_COLOR.crit,
	info: TONE_COLOR.info,
	done: TONE_COLOR.done,
	live: TONE_COLOR.live,
} satisfies Record<Tone, string>

/** Solid severity fill for inline meter bars. */
export const BAR_FILL: Record<SeverityLevel, string> = {
	ok: TONE_FILL.ok,
	warn: TONE_FILL.warn,
	crit: TONE_FILL.crit,
} satisfies Record<SeverityLevel, string>

/** Dimmer value-text tone used inside compact bar widgets. */
export const BAR_VALUE_TONE: Record<SeverityLevel, string> = {
	ok: "text-foreground-soft",
	warn: TONE_TEXT.warn,
	crit: TONE_TEXT.crit,
} satisfies Record<SeverityLevel, string>

/** Status dot fill. */
export const STATUS_DOT: Record<HostStatus, string> = {
	active: TONE_FILL.ok,
	idle: "bg-foreground-subtle",
	ended: "bg-foreground-faint",
} satisfies Record<HostStatus, string>

/** Status dot ring. */
export const STATUS_RING: Record<HostStatus, string> = {
	active: "ring-[color-mix(in_oklab,var(--color-severity-info)_45%,transparent)]",
	idle: "ring-border",
	ended: "ring-border",
} satisfies Record<HostStatus, string>

const STATUS_LABEL: Record<HostStatus, string> = {
	active: "Active",
	idle: "Idle",
	ended: "Ended",
} satisfies Record<HostStatus, string>

/** Human-readable status word, paired with color so it is never the sole signal. */
export function statusLabel(status: HostStatus): string {
	return STATUS_LABEL[status]
}

import { Number as Num, String as Str } from "effect"
export const SEVERITY_COLORS: Record<string, string> = {
	TRACE: "var(--color-severity-trace)",
	DEBUG: "var(--color-severity-debug)",
	INFO: "var(--color-severity-info)",
	WARN: "var(--color-severity-warn)",
	WARNING: "var(--color-severity-warn)",
	ERROR: "var(--color-severity-error)",
	FATAL: "var(--color-severity-fatal)",
	// Code review severities: Critical is also syslog's level; a Note is the review comment's blue.
	CRITICAL: "var(--color-severity-error)",
	NOTE: "var(--color-severity-debug)",
} satisfies Record<string, string>

/** A severity as text: its ink, which clears 4.5:1 where the fill colour above does not. */
const SEVERITY_INKS: Record<string, string> = {
	TRACE: "var(--severity-trace-ink)",
	DEBUG: "var(--severity-debug-ink)",
	INFO: "var(--severity-info-ink)",
	WARN: "var(--severity-warn-ink)",
	WARNING: "var(--severity-warn-ink)",
	ERROR: "var(--severity-error-ink)",
	FATAL: "var(--severity-fatal-ink)",
	CRITICAL: "var(--severity-error-ink)",
	NOTE: "var(--severity-debug-ink)",
} satisfies Record<string, string>

export const SEVERITY_ORDER = ["FATAL", "ERROR", "WARN", "WARNING", "INFO", "DEBUG", "TRACE"]

export function getSeverityColor(severity: string): string {
	return SEVERITY_COLORS[Str.toUpperCase(severity)] ?? "var(--color-muted-foreground)"
}

/** The colour for a severity set as text (`color`); fills and edges take `getSeverityColor`. */
export function getSeverityInk(severity: string): string {
	return SEVERITY_INKS[Str.toUpperCase(severity)] ?? "var(--color-muted-foreground)"
}

// Synonyms share a rank (WARN/WARNING, FATAL/CRITICAL); 0 is the most severe.
const SEVERITY_RANK: Record<string, number> = {
	FATAL: 0,
	CRITICAL: 0,
	ERROR: 1,
	WARN: 2,
	WARNING: 2,
	INFO: 3,
	DEBUG: 4,
	TRACE: 5,
} satisfies Record<string, number>

/** Sort rank for a log level, case-insensitive; unknown levels rank after every known one. */
export function severityRank(severity: string): number {
	return SEVERITY_RANK[Str.toUpperCase(severity)] ?? 99
}

/** Most severe first; unknown levels after the known ones, alphabetically. */
export function compareSeverity(a: string, b: string): number {
	return severityRank(a) !== severityRank(b)
		? Num.subtract(severityRank(a), severityRank(b))
		: Str.localeCompare(b)(a)
}

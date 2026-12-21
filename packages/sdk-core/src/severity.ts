// Console-level to OTel severity mapping, kept separate from `log-record.ts`
// so eager bundles importing only `Severity` do not pay for it.
import { Severity } from "./log-record"

/** A `Map`, not an object: a level string like `"constructor"` must not reach the prototype. */
const LEVELS = new Map<string, keyof typeof Severity>([
	["error", "ERROR"],
	["warn", "WARN"],
	["debug", "DEBUG"],
])

/** Severity for a console level: `log` and `info` are INFO. */
export function severityOf(level: string | undefined): {
	readonly number: number
	readonly text: keyof typeof Severity
} {
	const text = (level !== undefined ? LEVELS.get(level) : undefined) ?? "INFO"
	return { number: Severity[text], text }
}

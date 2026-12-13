// Display helpers for Drain log templates (`clusterLogPatterns` in
// `@maple/query-engine/observability`). Variables are `<*>` or a named mask (`LOG_TEMPLATE_MASKS`).

import { LOG_TEMPLATE_MASKS } from "@maple/query-client/log-patterns"
import { compareSeverity } from "@maple/ui/lib/severity"
import { Number as Num, Array as Arr, Record as Rec, String as Str } from "effect"

export interface TemplateSegment {
	readonly text: string
	readonly variable: boolean
}

const VARIABLE = new RegExp(
	`<\\*>|<(?:${Arr.join(
		Arr.map(LOG_TEMPLATE_MASKS, (mask) => mask.maskWith),
		"|",
	)})>`,
	"g",
)

/** Splits a template into literal and variable runs, in order, dropping empty literals. */
export function splitTemplate(template: string): ReadonlyArray<TemplateSegment> {
	const segments: TemplateSegment[] = []
	let last = 0
	for (const match of Str.matchAll(VARIABLE)(template)) {
		const index = match.index ?? 0
		if (index > last) segments.push({ text: Str.slice(last, index)(template), variable: false })
		segments.push({ text: match[0], variable: true })
		last = Num.sum(index, match[0].length)
	}
	if (last < template.length) segments.push({ text: Str.slice(last)(template), variable: false })
	return segments
}

/**
 * The longest whitespace-free literal token of a template. Drain rejoins tokens with
 * single spaces, so only one token is a substring of every matching body.
 */
export function patternSearchTerm(template: string): string {
	return Arr.reduce(
		Arr.flatMap(
			Arr.filter(splitTemplate(template), (segment) => !segment.variable),
			(segment: TemplateSegment) => Str.split(/\s+/)(segment.text),
		),
		"",
		(best, token) => (token.length > best.length ? token : best),
	)
}

export interface CountEntry {
	readonly name: string
	readonly count: number
}

/** Count map entries, largest first, ties by name. */
export function rankCounts(counts: Readonly<Record<string, number>>): ReadonlyArray<CountEntry> {
	return Arr.map(Rec.toEntries(counts), ([name, count]) => ({ name, count })).sort((a, b) =>
		b.count !== a.count ? Num.subtract(b.count, a.count) : Str.localeCompare(b.name)(a.name),
	)
}

/** Severity entries ordered by level (most severe first), not by count. */
export function severityBreakdown(counts: Readonly<Record<string, number>>): ReadonlyArray<CountEntry> {
	return Arr.map(Rec.toEntries(counts), ([name, count]) => ({ name, count })).sort((a, b) =>
		compareSeverity(a.name, b.name),
	)
}

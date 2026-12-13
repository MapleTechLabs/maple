/** Wire fixtures for the investigations list: one row per kind and state, on a fixed clock. */
import { V2Investigation } from "@maple/domain/http/v2"
import { DateTime, Number as Num, Array as Arr, Schema } from "effect"
import { VERDICT_LAB_CASES } from "../../../lab/verdict-fixture"

/** 2026-10-01 12:00 UTC: every fixture time is relative to it. */
export const LIST_NOW = Date.UTC(2026, 9, 1, 12)

const BASE = Arr.getUnsafe(VERDICT_LAB_CASES, 0).investigation
const decodeId = Schema.decodeSync(V2Investigation.fields.id)
const minutesAgo = (minutes: number) =>
	DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(LIST_NOW, Num.multiply(minutes, 60_000))))

type Overrides = Partial<V2Investigation> & Readonly<{ title?: string; scope?: string | null }>

/** An investigation numbered `n` (1 to 9: it spells the id), updated `minutes` ago, with `overrides` on top. */
export const listInvestigation = (n: number, minutes: number, overrides: Overrides = {}): V2Investigation => {
	const { title, scope, ...rest } = overrides
	const snapshot = { ...BASE.snapshot }
	if (title !== undefined) snapshot.title = title
	if (scope !== undefined) snapshot.scope = scope
	return {
		...BASE,
		id: decodeId(`${n}${n}${n}${n}${n}${n}${n}${n}-1111-4111-8111-111111111111`),
		snapshot,
		updated_at: minutesAgo(minutes),
		...rest,
	}
}

/** Two active, two finished: a diagnosed alert, a running question, a resolved error, a failed check. */
export const LIST_ROWS: ReadonlyArray<V2Investigation> = [
	listInvestigation(1, 4, {
		title: "Checkout p95 latency doubled after deploy 4f2c1a",
		status: "diagnosed",
		severity: "critical",
		confidence: "high",
	}),
	listInvestigation(2, 12, {
		title: "Why is search slow this afternoon?",
		scope: null,
		status: "investigating",
		subject: {
			type: "freeform",
			title: "Why is search slow this afternoon?",
			prompt: "Why?",
			context_refs: [],
		},
		seeded_by: "user",
		report: null,
		severity: null,
		confidence: null,
	}),
	listInvestigation(3, 300, {
		title: "TimeoutError: payment capture exceeded 30s",
		status: "resolved",
		severity: "high",
		confidence: "medium",
	}),
	listInvestigation(4, 2_000, {
		title: "Export job retries exhausted",
		status: "failed",
		error: "The model provider refused the request.",
		report: null,
		severity: null,
		confidence: null,
	}),
]

/** A page of the list as the API answers it. */
export const listPage = (data: ReadonlyArray<V2Investigation>, nextCursor: string | null = null) => ({
	data,
	hasMore: nextCursor !== null,
	nextCursor,
})

export const PAUSED_BUDGET = {
	enabled: true,
	ordinaryPaused: true,
	priorityPaused: false,
	pausedDimension: "runs",
	resumesAt: "2026-10-02T00:00:00.000Z",
} as const

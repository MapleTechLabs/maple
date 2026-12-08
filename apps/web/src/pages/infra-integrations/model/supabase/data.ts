import { getSupabaseProjects } from "@maple/web-data/warehouse/supabase-infra"
import { getSupabaseProjectInsights } from "@maple/web-data/warehouse/supabase-insights"
import { Effect, Result, Array as Arr } from "effect"
import { settled } from "@maple/views/data/load-failure"
import type { TimeWindow } from "../../../../data/time-range"
import type { SupabaseFleetInsights, SupabaseProjectRow } from "./model"

export const loadSupabaseProjects = (window: TimeWindow) =>
	getSupabaseProjects({ data: window }).pipe(
		Effect.map((response): ReadonlyArray<SupabaseProjectRow> => response.projects),
		settled,
	)

export const loadSupabaseInsights = (projectRef: string) =>
	getSupabaseProjectInsights({ data: { projectRef } }).pipe(settled)

/** Most projects the overview reads advisors for. */
export const FLEET_INSIGHTS_LIMIT = 10

/** Each project's insights, concurrently; a project whose read fails is listed, not fatal. */
export const loadSupabaseFleetInsights = (refs: ReadonlyArray<string>) =>
	Effect.forEach(
		refs.slice(0, FLEET_INSIGHTS_LIMIT),
		(ref) => Effect.map(loadSupabaseInsights(ref), (result) => ({ ref, result })),
		{ concurrency: "unbounded" },
	).pipe(
		Effect.map((reads): SupabaseFleetInsights => ({
			insights: Arr.flatMap(reads, ({ result }) => (Result.isSuccess(result) ? [result.success] : [])),
			failedRefs: Arr.flatMap(reads, ({ ref, result }) => (Result.isFailure(result) ? [ref] : [])),
		})),
	)

/** Which sources the overview shows and each one's state, from its reads and the shell's statuses. */
import type { InfraSurfaceLiteral } from "@maple/domain/http"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	type InfraSurfaces,
	NO_INTEGRATIONS_CONNECTED,
	type PresenceProbe,
	resolveInfraSurfaces,
} from "../../../../data/infra-surfaces"
import type { NavSurface } from "../../../root/shell/nav"
import type { NativeInfraSurfaces } from "../../../context"
import { failureOf, valueOf } from "../kit/results"
import type { SourceState } from "./Findings"
import { SOURCE_IDS, type SourceId, type SourceReading } from "./sources"

const SOURCE_SURFACES = {
	hosts: ["hosts"],
	containers: ["containers"],
	kubernetes: ["k8sPods", "k8sNodes", "k8sWorkloads"],
	cloudflare: ["cloudflare"],
	railway: ["railway"],
	vercel: ["vercel"],
	supabase: ["supabase"],
	planetscale: ["planetscale"],
	gcp: ["gcp"],
	aws: ["aws"],
} satisfies Readonly<{ [K in SourceId]: ReadonlyArray<NavSurface> }>

/** The page's own probe: its answer (the last one while a new window reads), failed, or none yet. */
export const probeOf = (
	result: AsyncResult.AsyncResult<ReadonlyArray<InfraSurfaceLiteral>, LoadFailure>,
): PresenceProbe => valueOf(result) ?? (failureOf(result) === null ? null : "failed")

/** The page's presence probe resolved against the shell's integration statuses. */
export const surfacesOf = (probe: PresenceProbe, infra: NativeInfraSurfaces | null): InfraSurfaces =>
	resolveInfraSurfaces(
		probe,
		infra?.integrations ?? NO_INTEGRATIONS_CONNECTED,
		infra?.remembered ?? undefined,
	)

/** The sources an org has, `null` while that is pending. A failed probe shows every source rather than hiding one. */
export const presentSources = (surfaces: InfraSurfaces): ReadonlyArray<SourceId> | null => {
	switch (surfaces._tag) {
		case "Pending":
			return null
		case "Every":
			return SOURCE_IDS
		case "Only":
			return Arr.filter(SOURCE_IDS, (id) =>
				Arr.some(SOURCE_SURFACES[id], (surface) => surfaces.surfaces.has(surface)),
			)
	}
}

/** One source's read as its row shows it. */
export const sourceStateOf = (result: AsyncResult.AsyncResult<SourceReading, LoadFailure>): SourceState => {
	const reading = valueOf(result)
	if (reading !== null)
		return reading.summary === null ? { status: "error" } : { status: "ready", summary: reading.summary }
	const failure = failureOf(result)
	return failure === null ? { status: "loading" } : { status: "error", failure }
}

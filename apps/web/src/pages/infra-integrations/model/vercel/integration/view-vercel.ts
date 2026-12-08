import type { VercelIntegrationStatus } from "@maple/domain/http"
import { Array as Arr } from "effect"
import { VERCEL_DRAINS, type VercelDrainFlag } from "./vercel-model"

/** The drains Maple installed, as Vercel lists them: only the enabled signals have one. */
export const drainNamesOf = (status: Pick<VercelIntegrationStatus, VercelDrainFlag>) =>
	Arr.flatMap(VERCEL_DRAINS, ({ flag, drain }) => (status[flag] ? [drain] : []))

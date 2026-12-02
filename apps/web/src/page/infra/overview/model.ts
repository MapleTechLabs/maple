import { InfraSurfaceLiteral } from "@maple/domain/http"
import { Schema } from "effect"
import { KeyedSchema } from "@maple/views/data/keyed"
import { LoadFailure } from "@maple/views/data/load-failure"
import { InfraSearch } from "../../../route/search"
import * as Frame from "../../kit/time-frame"
import * as InstallModal from "../kit/install-modal"
import { SourceReading } from "../../../native/pages/infra/overview/sources"

export {
	Finding,
	FindingTarget,
	HealthSegment,
	SOURCE_IDS,
	SourceId,
	SourceReading,
	SourceSummary,
} from "../../../native/pages/infra/overview/sources"

export const SourceSlot = KeyedSchema(SourceReading, LoadFailure)

export const Model = Schema.Struct({
	search: InfraSearch,
	frame: Frame.Model,
	/** The presence probe over the page's window. */
	presence: KeyedSchema(Schema.Array(InfraSurfaceLiteral), LoadFailure),
	sources: Schema.Struct({
		hosts: SourceSlot,
		containers: SourceSlot,
		kubernetes: SourceSlot,
		cloudflare: SourceSlot,
		railway: SourceSlot,
		vercel: SourceSlot,
		supabase: SourceSlot,
		planetscale: SourceSlot,
		gcp: SourceSlot,
		aws: SourceSlot,
	}),
	install: InstallModal.Model,
})
export type Model = typeof Model.Type

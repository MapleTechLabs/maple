/** `Telemetry` takes the module-scope declarations of both resources, whose providers differ. */
import { IngestKeys } from "../src/IngestKeys"
import { Local } from "../src/Local"
import { Telemetry } from "../src/Telemetry"

const Ingest = IngestKeys("ingest")
const Observability = Local("observability")

export const accepts = [
	Telemetry({ serviceName: "api", ingestKey: Ingest }),
	Telemetry({ serviceName: "api", local: Observability }),
	Telemetry({ serviceName: "api", ingestKey: Ingest, local: Observability }),
]

export const rejects = [
	// @ts-expect-error a local store has no ingest key
	Telemetry({ serviceName: "api", ingestKey: Observability }),
	// @ts-expect-error ingest keys are no local store
	Telemetry({ serviceName: "api", local: Ingest }),
]

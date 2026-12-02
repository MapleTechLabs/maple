import { GCP_INFRA_SERVICES, type GcpInfraServiceId } from "@maple/domain/gcp-infra"
import { Array as Arr } from "effect"

export const gcpTitles = (services: ReadonlyArray<{ readonly service: GcpInfraServiceId }>) =>
	Arr.join(
		Arr.map(services, ({ service }) => GCP_INFRA_SERVICES[service].title),
		", ",
	)

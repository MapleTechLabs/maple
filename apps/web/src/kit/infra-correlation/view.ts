// Where an infra correlation links to, and the link's class.

import { type InfraCorrelation } from "./correlations"
import { AppRoute, hrefOf } from "../../route/index"

export const LINK_CLASS =
	"inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-2xs text-muted-foreground hover:text-foreground active:text-foreground"

/** The matching infra detail route, per kind. */
export const correlationHref = (correlation: InfraCorrelation): string => {
	switch (correlation.kind) {
		case "container":
			return hrefOf(
				AppRoute.InfraContainer({
					containerName: correlation.identifier,
					search: correlation.hostName ? { host: correlation.hostName } : {},
				}),
			)
		case "pod":
			return hrefOf(
				AppRoute.InfraKubernetesPod({
					podName: correlation.identifier,
					search: correlation.namespace ? { namespace: correlation.namespace } : {},
				}),
			)
		case "node":
			return hrefOf(
				AppRoute.InfraKubernetesNode({
					nodeName: correlation.identifier,
					search: correlation.cluster !== undefined ? { cluster: correlation.cluster } : {},
				}),
			)
		case "host":
			return hrefOf(AppRoute.InfraHost({ hostName: correlation.identifier, search: {} }))
	}
}

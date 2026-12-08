// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { RepoScanFindingKind } from "@maple/domain/repo-scan"
import type { NativePageEnvelope } from "../../../context"
import { defineNativePage, type NativePageSpec } from "../../../island"
import { breadcrumbsOf } from "../sources"
import { RepoScanPage, RepoScanProps } from "./RepoScanPage"
import { preloadQuery } from "../../../queries/define"
import { ListRepoScanRepositories } from "../../../queries/security-repo-scan"
import { ListRepoScanFindings } from "../../../queries/security-repo-scan"

/** A rail link warms both reads, inside the `securityPosture` rollout only (the endpoints refuse it outside). */
const preloadOf = (kind: RepoScanFindingKind) => (_route: unknown, envelope: NativePageEnvelope) =>
	envelope.context.hasSecurityPosture === true
		? [
				preloadQuery(ListRepoScanRepositories, { orgId: envelope.context.orgId }),
				preloadQuery(ListRepoScanFindings, { orgId: envelope.context.orgId, kind }),
			]
		: []

/** The island specs, shared with the shell lab, which mounts the page on fixtures under them. */
export const secretsPageSpec: NativePageSpec<"SecuritySecrets", typeof RepoScanProps.Type> = {
	routes: ["SecuritySecrets"],
	key: () => "security-secrets",
	propsSchema: RepoScanProps,
	props: (_route, envelope) => ({ ...envelope, kind: "secret" }),
	breadcrumbs: breadcrumbsOf("secrets"),
	preload: preloadOf("secret"),
}

export const iacPageSpec: NativePageSpec<"SecurityIac", typeof RepoScanProps.Type> = {
	routes: ["SecurityIac"],
	key: () => "security-iac",
	propsSchema: RepoScanProps,
	props: (_route, envelope) => ({ ...envelope, kind: "misconfiguration" }),
	breadcrumbs: breadcrumbsOf("iac"),
	preload: preloadOf("misconfiguration"),
}

/** `/security/secrets`: credentials gitleaks found in the connected repositories' history. */
export const secretsPage = defineNativePage("SecuritySecrets", RepoScanPage, secretsPageSpec)

/** `/security/iac`: Trivy's misconfiguration checks on the connected repositories' infrastructure code. */
export const iacPage = defineNativePage("SecurityIac", RepoScanPage, iacPageSpec)

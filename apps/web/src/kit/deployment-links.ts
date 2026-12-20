import { shortId } from "@maple/ui/lib/ids"
import { AppRoute, hrefOf } from "../route"

/** A commit as the short sha; any other release string as written. */
export const releaseLabel = (release: string | null): string =>
	release === null ? "no release" : /^[0-9a-f]{12,64}$/.test(release) ? shortId(release, "sha") : release

export const deploymentHref = (id: string) => hrefOf(AppRoute.Deployments({ search: { id } }))

/** The status pages area's reads, as queries keyed by org. */
import { StatusPageId } from "@maple/domain"
import { StatusPagePublicSnapshot } from "@maple/domain/status-page"
import {
	StatusPageConfig,
	V2StatusPage,
	V2StatusPageComponent,
	V2StatusPageCustomDomain,
	V2StatusPageIncident,
} from "@maple/domain/http/v2"
import { Query } from "effect/ui"
import { Schema } from "effect"
import { LoadFailure } from "@maple/views/data/load-failure"
import {
	listComponents,
	listPageIncidents,
	listPageSummaries,
	retrieveCustomDomain,
	retrievePage,
	retrievePageConfig,
	viewPage,
} from "../pages/status-pages/api"
import { StatusPageSummary } from "../pages/status-pages/model/shared/derive"

/** Every query of a status page or its parts; a write to one invalidates it. */
export const StatusPagesTag = Query.Tag("statusPages")

/** The custom domain alone: it moves on the server's schedule, so it is read again on its own. */
export const StatusPageCustomDomainTag = Query.Tag("statusPageCustomDomain")

/** The page as visitors would see it now, whatever its visibility: how members read an internal page. */
export class ViewStatusPage extends Query.Service<ViewStatusPage>()("maple/ViewStatusPage", {
	args: { orgId: Schema.String, pageId: StatusPageId },
	success: StatusPagePublicSnapshot,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [StatusPagesTag],
}) {
	static readonly layer = this.toLayer(({ pageId }) => viewPage(pageId))
}

/** Every page of the org with its components and open incidents: the list's cards. */
export class ListStatusPageSummaries extends Query.Service<ListStatusPageSummaries>()(
	"maple/ListStatusPageSummaries",
	{
		args: { orgId: Schema.String },
		success: Schema.Array(StatusPageSummary),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [StatusPagesTag],
	},
) {
	static readonly layer = this.toLayer(() => listPageSummaries)
}

const pageArgs = { orgId: Schema.String, pageId: StatusPageId }

/** One page's settings, look and publish state. */
export class RetrieveStatusPage extends Query.Service<RetrieveStatusPage>()("maple/RetrieveStatusPage", {
	args: pageArgs,
	success: V2StatusPage,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [StatusPagesTag],
}) {
	static readonly layer = this.toLayer(({ pageId }) => retrievePage(pageId))
}

/** The page's components in page order. */
export class ListStatusPageComponents extends Query.Service<ListStatusPageComponents>()(
	"maple/ListStatusPageComponents",
	{
		args: pageArgs,
		success: Schema.Array(V2StatusPageComponent),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [StatusPagesTag],
	},
) {
	static readonly layer = this.toLayer(({ pageId }) => listComponents(pageId))
}

/** The page's incidents and maintenance, open and closed, newest first. */
export class ListStatusPageIncidents extends Query.Service<ListStatusPageIncidents>()(
	"maple/ListStatusPageIncidents",
	{
		args: pageArgs,
		success: Schema.Array(V2StatusPageIncident),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [StatusPagesTag],
	},
) {
	static readonly layer = this.toLayer(({ pageId }) => listPageIncidents(pageId))
}

/** The page's custom domain and whether this deployment offers them; it moves on the server's schedule. */
export class RetrieveStatusPageCustomDomain extends Query.Service<RetrieveStatusPageCustomDomain>()(
	"maple/RetrieveStatusPageCustomDomain",
	{
		args: pageArgs,
		success: V2StatusPageCustomDomain,
		error: LoadFailure,
		staleTime: "0 seconds",
		tags: [StatusPagesTag, StatusPageCustomDomainTag],
	},
) {
	static readonly layer = this.toLayer(({ pageId }) => retrieveCustomDomain(pageId))
}

/** The page as one document (`GET …/config`): read fresh whenever the JSON editor opens. */
export class RetrieveStatusPageConfig extends Query.Service<RetrieveStatusPageConfig>()(
	"maple/RetrieveStatusPageConfig",
	{
		args: pageArgs,
		success: StatusPageConfig,
		error: LoadFailure,
		staleTime: "0 seconds",
		tags: [StatusPagesTag],
	},
) {
	static readonly layer = this.toLayer(({ pageId }) => retrievePageConfig(pageId))
}

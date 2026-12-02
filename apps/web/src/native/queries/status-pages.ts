// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The status pages area's reads, as queries keyed by org. */
import { StatusPageId } from "@maple/domain"
import { StatusPagePublicSnapshot } from "@maple/domain/status-page"
import { Query } from "@effect/ui"
import { Schema } from "effect"
import { LoadFailure } from "@maple/views/data/load-failure"
import { listPageSummaries, viewPage } from "../pages/status-pages/api"
import { StatusPageSummary } from "../../page/status-pages/shared/derive"

/** Every query of a status page or its parts; a write to one invalidates it. */
export const StatusPagesTag = Query.Tag("statusPages")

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

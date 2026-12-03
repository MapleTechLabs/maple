// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The status pages list's messages, and the Commands that answer with them. */
import { StatusPageId } from "@maple/domain"
import { statusPageOrgKey } from "@maple/domain/status-page"
import { Command, UiSchema } from "@effect/ui"
import { Clock, Effect, Schema } from "effect"
import { LoadFailure } from "@maple/views/data/load-failure"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { StatusPagesTag } from "../../../queries/status-pages"
import { deletePage } from "../api"

export const ListMessage = UiSchema.TaggedEnum({
	ReadClock: { nowMs: Schema.Number },
	ComputedOrgKey: { orgKey: Schema.String },
	/** The pages answered again: the cards' relative times read a fresh clock. */
	ChangedPages: {},
	ClickedRetry: {},
	/** A row's "..." menu picked `value` (an open, Edit or Delete). */
	PickedRowAction: { pageId: StatusPageId, value: Schema.String },
	ClickedConfirmDelete: {},
	/** Escape, Cancel or the backdrop on the delete dialog. */
	RequestedCloseDeleteDialog: {},
	SucceededDeletePage: {},
	FailedDeletePage: { failure: LoadFailure },
})
export type ListMessage = typeof ListMessage.Type

/** The clock, for the cards' "Published 3h ago". */
export const ReadListClock = Command.make("statusPages/ReadListClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => ListMessage.ReadClock({ nowMs })),
)

/** The org's address key (`statusPageOrgKey`, a SHA-256 digest), off the update path. */
export const ComputeListOrgKey = Command.make(
	"statusPages/ComputeListOrgKey",
	{ args: { orgId: Schema.String } },
	({ orgId }) => Effect.map(statusPageOrgKey(orgId), (orgKey) => ListMessage.ComputedOrgKey({ orgKey })),
)

/** The public page in a new tab: a menu item has no `<a>` to carry `target="_blank"`. */
export class OpenPageInNewTab extends Command.Service<OpenPageInNewTab>()("statusPages/OpenPageInNewTab", {
	args: { url: Schema.String },
}) {
	static readonly layer = this.toLayer(({ url }) =>
		Effect.sync(() => {
			window.open(url, "_blank", "noopener,noreferrer")
		}),
	)
}

/** Try again: the pages are read again. */
export class RetryStatusPages extends Command.Service<RetryStatusPages>()("statusPages/RetryList", {
	invalidates: () => [StatusPagesTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Deletes a page; the list is read again once it is gone. */
export class DeleteListedPage extends Command.Service<DeleteListedPage>()("statusPages/DeleteListedPage", {
	args: { pageId: StatusPageId },
	success: ListMessage,
	invalidates: () => [StatusPagesTag],
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ pageId }) =>
				deletePage(pageId).pipe(
					Effect.provideService(MapleApiV2Client, client),
					Effect.match({
						onSuccess: () => ListMessage.SucceededDeletePage(),
						onFailure: (failure) => ListMessage.FailedDeletePage({ failure }),
					}),
				)
		}),
	)
}

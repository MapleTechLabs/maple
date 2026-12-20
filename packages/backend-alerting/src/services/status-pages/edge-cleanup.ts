import { statusPageAddress } from "@maple/domain/status-page"
import type { OrgId, StatusPageId } from "@maple/primitives"
import { Effect, Option } from "effect"
import { StatusPageStore } from "./StatusPageStore"

/**
 * Try to take a deleted page off the edge immediately after commit. The publisher still drains
 * the queued cleanup, including Cloudflare resources, even when this worker has no edge binding.
 */
export const cleanDeletedPageEdge = ({
	orgId,
	pageId,
	slug,
	hostname,
}: {
	readonly orgId: OrgId
	readonly pageId: StatusPageId
	readonly slug: string
	readonly hostname: string | null
}) =>
	Effect.gen(function* () {
		const binding = yield* Effect.serviceOption(StatusPageStore)
		if (Option.isNone(binding)) return
		const store = binding.value
		yield* store.deletePage(pageId)

		// Either address (including the legacy bare slug) and the hostname can be reused at once.
		const orgAddress = yield* statusPageAddress(orgId, slug)
		yield* Effect.forEach(
			[orgAddress, slug],
			(address) =>
				Effect.flatMap(store.readSlugRoute(address), (owner) =>
					owner === pageId ? store.deleteRoutes({ address, hostnames: [] }) : Effect.void,
				),
			{ discard: true },
		)
		if (hostname !== null && (yield* store.readHostRoute(hostname)) === pageId)
			yield* store.deleteHostRoute(hostname)
	}).pipe(
		Effect.catch((error) =>
			Effect.logWarning("Status page edge data not deleted").pipe(
				Effect.annotateLogs({
					"maple.status_page.id": pageId,
					"error.type": error._tag,
					"error.message": error.message,
				}),
			),
		),
	)

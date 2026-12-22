import { formatNumber } from "@maple/ui/lib/format"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { AsyncResult } from "effect/reactivity"
import type { PodsPage } from "../../../queries/kubernetes"
import { valueOf } from "./results"

/** Beside a detail page's Pods heading: "12", or "Top 200 of 340" past the read's limit. */
export const podsCount = (pods: AsyncResult.AsyncResult<PodsPage, LoadFailure>): string | undefined => {
	const page = valueOf(pods)
	if (page === null || page.data.length === 0) return undefined
	return page.totalCount > page.data.length
		? `Top ${page.data.length} of ${formatNumber(page.totalCount)}`
		: formatNumber(page.data.length)
}

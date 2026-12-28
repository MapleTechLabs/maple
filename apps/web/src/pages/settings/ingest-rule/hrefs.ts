import type { IngestRuleId } from "@maple/domain"
import { IngestRulePublicId } from "@maple/domain/http/v2"
import { PARSE_ERROR_KEY } from "@maple/domain/ingest-rules"
import { applyLogsWhereClause } from "@maple/views/logs/explorer/advanced-filter-sync"
import { Option, Schema } from "effect"
import { AppRoute, hrefOf } from "../../../route"
import { logsHref, type SearchInput } from "../../logs/list-search"
import type { ImpactWindow } from "./impact"
import type { TemplateId } from "./templates"

const encodePublicId = Schema.encodeSync(IngestRulePublicId)
const decodePublicId = Schema.decodeUnknownOption(IngestRulePublicId)

export const ruleIdFromUrl = (raw: string): Option.Option<IngestRuleId> => decodePublicId(raw)

export const ruleHref = (id: IngestRuleId): string =>
	hrefOf(AppRoute.IngestRule({ ruleId: encodePublicId(id) }))

export const newRuleHref = (template?: TemplateId): string =>
	hrefOf(AppRoute.IngestRuleNew({ search: template === undefined ? {} : { template } }))

/** The stored logs a parse step failed on, over the impact panel's window. */
export const failedLogsHref = (window: ImpactWindow): string => {
	const search: SearchInput = { timePreset: window }
	return logsHref(applyLogsWhereClause(search, `attr.${PARSE_ERROR_KEY} exists`))
}

export const ingestionHref = (): string => hrefOf(AppRoute.Settings({ search: { tab: "ingestion" } }))

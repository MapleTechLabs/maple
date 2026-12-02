/** The audit log's fixtures: the lab's morning of entries, and the settings search an entry's link opens. */
import type { V2AuditLogEntry } from "@maple/domain/http/v2"
import { Option } from "effect"
import { fromString } from "foldkit/url"
import { entryHref } from "../../../../page/settings/audit-log/view-detail"
import { urlToAppRoute } from "../../../../route"
import type { SettingsSearch } from "../../../../route/search"

export { AUDIT_ENTRIES, AUDIT_MEMBERS, AUDIT_NOW } from "../../../../lab/audit-log-fixture"

/** The settings search an entry's link opens, read the way the app reads a URL. */
export const linkedSearchOf = (entry: V2AuditLogEntry): typeof SettingsSearch.Type => {
	const route = urlToAppRoute(Option.getOrThrow(fromString(`https://maple.test${entryHref(entry)}`)))
	return route._tag === "Settings" ? route.search : {}
}

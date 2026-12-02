/** The link to one audit entry: the log ending at it, with it open. */
import { encodePublicId, PublicIdPrefixes, type V2AuditLogEntry } from "@maple/domain/http/v2"
import { DateTime } from "effect"
import { auditEntryHref } from "../../../../page/kit/audit-entry-link"

/** The audit log ending at one entry, with that entry open. */
export const entryHref = (entry: V2AuditLogEntry): string =>
	auditEntryHref(
		DateTime.toEpochMillis(DateTime.makeUnsafe(entry.occurred_at)),
		encodePublicId(PublicIdPrefixes.auditLogEntry, entry.id),
		entry.occurred_at,
	)

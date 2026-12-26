import type { MigrationFileSignal } from "@maple/domain/migration/model"
import type { MigrationId, OrgId } from "@maple/primitives"

/** Every migration file of an org; the slash keeps `org_a` off `org_ab`. */
export const migrationUploadOrgPrefix = (orgId: OrgId): string => `v1/${orgId}/`

/** Every file of one migration. */
export const migrationUploadPrefix = (orgId: OrgId, migrationId: MigrationId): string =>
	`${migrationUploadOrgPrefix(orgId)}${migrationId}/`

/** One upload of one part. Each upload has its own key, so replacing a file never changes a stored one. */
export const migrationUploadKey = (file: {
	readonly orgId: OrgId
	readonly migrationId: MigrationId
	readonly tool: string
	readonly signal: MigrationFileSignal
	readonly day: string
	readonly part: number
	readonly uploadId: string
}): string =>
	`${migrationUploadPrefix(file.orgId, file.migrationId)}${file.tool}/${file.signal}/${file.day}/${file.part}-${file.uploadId}.ndjson.gz`

import { PGlite } from "@electric-sql/pglite"
import { expect, it } from "@effect/vitest"
import { INGEST_GATEWAY_ROLE, ingestRoleMembershipSql } from "@maple/db/roles"
import { INGEST_ROLE_MEMBERSHIP_CHECK_SQL } from "@maple/infra/ingest-role-membership"

it("verifies bare and branch-suffixed ingest role membership with Postgres parameter typing", async () => {
	const pg = new PGlite()
	try {
		await pg.exec(
			`CREATE ROLE ${INGEST_GATEWAY_ROLE} NOLOGIN; CREATE ROLE login_bare NOLOGIN; CREATE ROLE login_suffixed NOLOGIN;`,
		)
		await pg.exec(ingestRoleMembershipSql("login_bare"))
		await pg.exec(ingestRoleMembershipSql("login_suffixed.branch123"))

		const bare = await pg.query<{ is_member: boolean }>(INGEST_ROLE_MEMBERSHIP_CHECK_SQL, [
			"login_bare",
			INGEST_GATEWAY_ROLE,
		])
		expect(bare.rows).toEqual([{ is_member: true }])

		const suffixed = await pg.query<{ is_member: boolean }>(INGEST_ROLE_MEMBERSHIP_CHECK_SQL, [
			"login_suffixed.branch123",
			INGEST_GATEWAY_ROLE,
		])
		expect(suffixed.rows).toEqual([{ is_member: true }])

		await pg.exec(`REVOKE ${INGEST_GATEWAY_ROLE} FROM login_suffixed`)
		const revoked = await pg.query<{ is_member: boolean }>(INGEST_ROLE_MEMBERSHIP_CHECK_SQL, [
			"login_suffixed.branch123",
			INGEST_GATEWAY_ROLE,
		])
		expect(revoked.rows).toEqual([{ is_member: false }])
	} finally {
		await pg.close()
	}
})

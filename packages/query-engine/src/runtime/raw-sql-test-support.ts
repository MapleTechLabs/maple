import { Brand } from "effect"
import type { PreparedRawSqlSql } from "./raw-sql"

/**
 * Test-only helper for direct `rawSqlQuery(...)` tests that intentionally bypass
 * `prepareRawSql`. Never import from production code.
 */
export const unsafePreparedRawSqlForTests = Brand.nominal<PreparedRawSqlSql>()

import * as T from "@maple-dev/effect-orm/clickhouse"
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { DateTimeUtcFromWarehouse } from "./datetime"

const decode = Schema.decodeUnknownSync(DateTimeUtcFromWarehouse)
const encode = Schema.encodeSync(DateTimeUtcFromWarehouse)

// What effect-orm's `T.dateTime` / `T.dateTime64` columns hand the backend.
const fromColumn = Schema.decodeUnknownSync(T.dateTime.schema)

describe("DateTimeUtcFromWarehouse", () => {
	it("round-trips the DateTime wire string byte for byte", () => {
		for (const wire of ["2026-10-07 10:00:00", "1970-01-01 00:00:00", "2024-02-29 23:59:59"]) {
			expect(encode(decode(wire))).toBe(wire)
			expect(encode(fromColumn(wire))).toBe(wire)
		}
	})

	it("rejects non-timestamps and impossible dates", () => {
		for (const bad of ["", "2026", "Oct 7 2026", "2026-02-30 00:00:00", "2026-10-07 24:00:00"]) {
			expect(() => decode(bad), bad).toThrow()
		}
	})
})

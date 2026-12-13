// Shared fixtures for the delivery transport suites.
import { AlertDeliveryError } from "@maple/domain/http"
import { Effect } from "effect"
import { executeSql, type TestDb } from "@maple/backend/testing/test-pglite"
import type { EffectTransportDeps } from "./Transport"

const unexpectedLinearCall = () =>
	Effect.fail(new AlertDeliveryError({ message: "unexpected Linear call", destinationType: "linear" }))

/** Linear deps for suites that send to no Linear destination: every call fails. */
export const unusedLinear: EffectTransportDeps["linear"] = {
	request: unexpectedLinearCall,
	findThread: unexpectedLinearCall,
	saveThread: unexpectedLinearCall,
	features: unexpectedLinearCall,
}

/** Makes every send ledger write fail, as an unreachable or failing database would. */
export const refuseLedgerWrites = async (testDb: TestDb) => {
	await executeSql(
		testDb,
		`create function refuse_ledger() returns trigger language plpgsql as
		 $$ begin raise exception 'ledger unavailable'; end $$`,
	)
	await executeSql(
		testDb,
		`create trigger refuse_ledger before insert on alert_delivery_sends
		 for each row execute function refuse_ledger()`,
	)
}

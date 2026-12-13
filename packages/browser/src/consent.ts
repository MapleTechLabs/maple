import { consentAllowedSince, currentConsentGrant } from "@maple/browser-session"
import type { HrTime } from "@opentelemetry/api"
import type { BatchExporter } from "./sdk/batch"
import type { ExportResult } from "./sdk/span"

/** Grant membership covers same-tick withdrawals. The timestamp also excludes backdated events. */
export class ConsentExporter<T extends object> implements BatchExporter<T> {
	constructor(
		private readonly inner: BatchExporter<T>,
		private readonly time: (item: T) => HrTime,
	) {}

	export(items: T[], callback: (result: ExportResult) => void): void {
		const grant = currentConsentGrant()
		const since = consentAllowedSince()
		const eligible = items.filter((item) => {
			if (!grant?.has(item)) return false
			const [seconds, nanos] = this.time(item)
			// Adding the fraction to epoch milliseconds would round away a 1 ns difference.
			return nanos >= (since - seconds * 1_000) * 1_000_000
		})
		if (eligible.length === 0) callback({ code: 0 })
		else this.inner.export(eligible, callback)
	}

	shutdown(): Promise<void> {
		return this.inner.shutdown()
	}
}

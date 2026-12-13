/**
 * Fixture rows for `/lab/worst-case`: one realistic worst case per surface,
 * and a "demo" twin of the same shape with short benign values, so a hardening
 * pass can be screenshotted before and after on identical inputs.
 */
import * as DateTime from "effect/DateTime"
import * as Num from "effect/Number"
import type { ListHostsResponse } from "@maple/domain/http"
import type { Finding } from "../pages/infra/overview/summaries"

// Relative and domain-typed imports keep this fixture loadable from apps/web.
type HostRow = ListHostsResponse["data"][number]

export type WorstCaseMode = "demo" | "worst"

export const LONG_SERVICE = "checkout-service-payments-reconciliation-worker-eu-west-1"
export const LONG_HOST = "ip-10-142-87-203.eu-central-1.compute.internal"
export const LONG_IMAGE =
	"123456789012.dkr.ecr.eu-west-1.amazonaws.com/platform/checkout-service@sha256:9f8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f0e9d8c7b6a5f4e3d2c1b0a9f8e"

const NOW = DateTime.nowUnsafe().epochMilliseconds
const ago = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(NOW, ms)))

/* Formatters ------------------------------------------------------------------------------- */

/* Infra ------------------------------------------------------------------------------------ */

const host = (hostName: string, cpuPct: number, memoryPct: number, diskPct: number): HostRow => ({
	hostName,
	osType: "linux",
	hostArch: "amd64",
	cloudProvider: "aws",
	lastSeen: ago(4_000),
	cpuPct,
	memoryPct,
	diskPct,
	load15: Num.multiply(cpuPct, 8),
	// 8 cores, 16 GiB, a 2 TiB disk: the widest figures the lane has to hold ("11.36 / 8 cores",
	// "15.8 GB / 16.0 GB", "2.0 TB / 2.0 TB").
	cpuCores: 8,
	memoryUsedBytes: Num.round(Num.multiply(Num.multiply(memoryPct, 16), 1024 ** 3), 0),
	memoryTotalBytes: Num.multiply(16, 1024 ** 3),
	diskUsedBytes: Num.round(Num.multiply(Num.multiply(diskPct, 2), 1024 ** 4), 0),
	diskTotalBytes: Num.multiply(2, 1024 ** 4),
})

export function hosts(mode: WorstCaseMode): ReadonlyArray<HostRow> {
	if (mode === "demo") return [host("api-01", 0.42, 0.51, 0.3), host("worker-02", 0.18, 0.33, 0.2)]
	return [
		host(LONG_HOST, 0.97, 0.99, 1),
		host("ip-10-142-87-204.eu-central-1.compute.internal", 0, 0, 0),
		{ ...host("db", 1.42, 0.5, 0.2), osType: "", hostArch: "", cloudProvider: "" },
	]
}

export function finding(mode: WorstCaseMode): Finding {
	const name = mode === "demo" ? "api-01" : LONG_HOST
	return {
		key: `wc-${name}`,
		source: "hosts",
		tone: "crit",
		title: `${name} at 97% CPU`,
		detail:
			mode === "demo"
				? "Peak 99% over the window"
				: `Peak 99.97% over the window, load15 7.76 on 8 vCPU, memory 99%, disk 100%, ${LONG_IMAGE}`,
		target: { kind: "host", hostName: name },
	}
}

/* Legend ----------------------------------------------------------------------------------- */

/* Logs + attributes ------------------------------------------------------------------------ */

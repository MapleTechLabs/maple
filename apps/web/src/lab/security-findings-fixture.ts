import { SecurityFindingsListResponse } from "@maple/domain/http"
import { Number as Num, Array as Arr, Schema } from "effect"

// Findings for `/security/findings`: one of each source ranked worst first, an org with every
// source clear, and one whose Cloud read failed and whose Devices are not connected.

type Encoded = typeof SecurityFindingsListResponse.Encoded

const DAY = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)
const TARGET_ID = "5ec0a0d1-0000-4000-8000-000000000001"
const REPOSITORY_ID = "5ec0a0d1-0000-4000-8000-0000000000aa"

export const OWNER_ADA = { userId: "user_ada", name: "Ada Lovelace", email: "ada@acme.dev" }
export const OWNER_GRACE = { userId: "user_grace", name: null, email: "grace@acme.dev" }
export const findingOwners = [OWNER_ADA, OWNER_GRACE]

const decode = (page: Encoded) => Schema.decodeSync(SecurityFindingsListResponse)(page)

const windowOf = (nowMs: number) => ({ startTime: Num.subtract(nowMs, Num.multiply(7, DAY)), endTime: nowMs })

const ALL_READ: Encoded["sources"] = [
	{ source: "code", state: "findings", summary: "2 repositories audited.", matched: 1 },
	{ source: "dependencies", state: "findings", summary: "2 of 2 repositories scanned.", matched: 1 },
	{ source: "exposure", state: "findings", summary: "1 probed path answered with a 2xx.", matched: 1 },
	{ source: "runtimes", state: "findings", summary: "4 services report a runtime.", matched: 1 },
	{ source: "cloud", state: "findings", summary: "1 AWS account.", matched: 1 },
	{ source: "devices", state: "findings", summary: "1 Fleet server.", matched: 1 },
]

export const populatedFindings = (nowMs: number) =>
	decode({
		findings: [
			{
				source: "code",
				findingKey: `acme/shop@main#sqli-orders-export`,
				severity: "critical",
				title: "SQL injection in the orders export filter",
				resource: "acme/shop@main src/orders/export.ts:88",
				status: "open",
				detail: "confirmed",
				services: [{ service: "shop-api", environment: "production" }],
				firstSeenAt: Num.subtract(nowMs, Num.multiply(12, DAY)),
				lastSeenAt: Num.subtract(nowMs, DAY),
				link: { _tag: "code", targetId: TARGET_ID, fingerprint: "sqli-orders-export" },
				owner: { actorId: "5ec0a0d1-0000-4000-8000-0000000000c1", userId: OWNER_ADA.userId },
				due: { at: Num.subtract(nowMs, Num.multiply(5, DAY)), source: "policy" },
				overdue: true,
				ticket: {
					provider: "linear",
					identifier: "SEC-12",
					url: "https://linear.app/acme/issue/SEC-12",
					state: "In Progress",
				},
			},
			{
				source: "exposure",
				findingKey: "legacy-admin:/.env",
				severity: "critical",
				title: "Secrets probe answered: /.env",
				resource: "legacy-admin admin.acme.dev/.env",
				status: "open",
				detail: "3 probe requests got a 200; check the path serves nothing sensitive.",
				services: [{ service: "legacy-admin", environment: "" }],
				firstSeenAt: null,
				lastSeenAt: Num.subtract(nowMs, Num.multiply(Num.multiply(Num.multiply(2, 60), 60), 1000)),
				link: { _tag: "exposure" },
				owner: null,
				due: null,
				overdue: false,
				ticket: null,
			},
			{
				source: "cloud",
				findingKey: "aws:111111111111:us-east-1:guardduty:9ac3f1",
				severity: "high",
				title: "EC2 instance is querying a domain associated with cryptocurrency mining",
				resource: "i-0a1b2c3d4e5f60718",
				status: "open",
				detail: "GuardDuty, us-east-1",
				services: [],
				firstSeenAt: Num.subtract(nowMs, Num.multiply(3, DAY)),
				lastSeenAt: Num.subtract(nowMs, Num.multiply(Num.multiply(Num.multiply(4, 60), 60), 1000)),
				link: {
					_tag: "cloud",
					connectionId: "8a3c6f1e-6b8f-4e6b-9a1e-2f4c5d6e7f80",
					region: "us-east-1",
					source: "guardduty",
					findingId: "9ac3f1",
				},
				owner: { actorId: "5ec0a0d1-0000-4000-8000-0000000000c2", userId: OWNER_GRACE.userId },
				due: { at: Num.sum(nowMs, Num.multiply(10, DAY)), source: "manual" },
				overdue: false,
				ticket: null,
			},
			{
				source: "dependencies",
				findingKey: "acme/shop:bun.lock:npm:undici:GHSA-c76h-2ccp-4975",
				severity: "high",
				title: "undici 6.19.2: Use of insufficiently random values",
				resource: "acme/shop bun.lock",
				status: "open",
				detail: "CVE-2025-22150 (GHSA-c76h-2ccp-4975). Transitive: upgrade the package that pulls it in.",
				services: [{ service: "shop-api", environment: "production" }],
				firstSeenAt: Num.subtract(nowMs, Num.multiply(30, DAY)),
				lastSeenAt: Num.subtract(nowMs, DAY),
				link: { _tag: "dependencies", repositoryId: REPOSITORY_ID },
				owner: null,
				due: null,
				overdue: false,
				ticket: null,
			},
			{
				source: "devices",
				findingKey: "cve:fleet:conn_fleet_acme:CVE-2024-38063",
				severity: "high",
				title: "CVE-2024-38063 on 14 devices",
				resource: "Fleet (Acme)",
				status: "open",
				detail: "Windows TCP/IP, fixed in the August 2024 update.",
				services: [],
				firstSeenAt: Num.subtract(nowMs, Num.multiply(9, DAY)),
				lastSeenAt: Num.subtract(nowMs, Num.multiply(Num.multiply(60, 60), 1000)),
				link: { _tag: "devices" },
				owner: null,
				due: null,
				overdue: false,
				ticket: null,
			},
			{
				source: "runtimes",
				findingKey: "checkout|production|Node.js 18.19.0",
				severity: "medium",
				title: "Node.js 18.19.0: end of life since 2025-04-30 (cycle 18)",
				resource: "checkout",
				status: "open",
				detail: "upgrade to 22.11.0 or a supported cycle",
				services: [{ service: "checkout", environment: "production" }],
				firstSeenAt: null,
				lastSeenAt: Num.subtract(nowMs, Num.multiply(Num.multiply(10, 60), 1000)),
				link: { _tag: "runtimes" },
				owner: null,
				due: null,
				overdue: false,
				ticket: null,
			},
		],
		total: 6,
		nextOffset: null,
		sources: ALL_READ,
		window: windowOf(nowMs),
	})

export const clearFindings = (nowMs: number) =>
	decode({
		findings: [],
		total: 0,
		nextOffset: null,
		sources: Arr.map(ALL_READ, (source) => ({ ...source, state: "clear", matched: 0 })),
		window: windowOf(nowMs),
	})

/** Cloud could not be read and Devices has nothing connected: the list says so instead of looking clear. */
export const partialFindings = (nowMs: number) => {
	const populated = Schema.encodeSync(SecurityFindingsListResponse)(populatedFindings(nowMs))
	return decode({
		...populated,
		findings: Arr.filter(
			populated.findings,
			(finding) => finding.source !== "cloud" && finding.source !== "devices",
		),
		total: 4,
		sources: [
			...ALL_READ.slice(0, 4),
			{
				source: "cloud",
				state: "unavailable",
				summary: "Could not read cloud findings: database unavailable.",
				matched: 0,
			},
			{
				source: "devices",
				state: "not_connected",
				summary: "No device management tool is connected.",
				matched: 0,
			},
		],
	})
}

/**
 * DNS validation for ACM certificates whose zone is on Cloudflare, using alchemy's native
 * `AWS.ACM.Certificate` (`dnsValidation: "external"`), `AWS.ACM.validationRecordsOf`,
 * `Cloudflare.DNS.Record`, and `AWS.ACM.CertificateValidation`.
 *
 * Legacy tombstone providers (`Maple.ACM.ValidationRecord`, `Maple.ACM.CertificateIssued`) stay
 * registered with no-op deletes until every stage deploys past the custom-provider migration.
 */
import * as ips from "@distilled.cloud/cloudflare/ips"
import { adopt } from "alchemy/AdoptPolicy"
import * as AWS from "@alchemy.run/aws"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Output from "alchemy/Output"
import * as Provider from "alchemy/Provider"
import { Resource } from "alchemy/Resource"
import { Effect, Layer, Schema, String as Str } from "effect"
import { requiredPlain } from "../env.ts"
import type { AwsRegionName } from "./stage.ts"

/** A Cloudflare zone lookup or ACM validation failure. */
export class AcmValidationError extends Schema.TaggedError<AcmValidationError>()(
	"Maple.ACM.ValidationError",
	{
		certificateArn: Schema.optionalKey(Schema.String),
		hostname: Schema.optionalKey(Schema.String),
		message: Schema.String,
	},
) {}

// Legacy resource types kept delete-only so existing stages cleanly reap pre-migration state rows.
const LegacyAcmValidationRecord = Resource<
	Resource<"Maple.ACM.ValidationRecord", Record<string, unknown>, Record<string, unknown>>
>("Maple.ACM.ValidationRecord")
const LegacyAcmCertificateIssued = Resource<
	Resource<"Maple.ACM.CertificateIssued", Record<string, unknown>, Record<string, unknown>>
>("Maple.ACM.CertificateIssued")

const legacyTombstone = <T extends string>(
	resource: ReturnType<typeof Resource<Resource<T, Record<string, unknown>, Record<string, unknown>>>>,
) =>
	Provider.succeed(resource, {
		nuke: { skip: true },
		list: () => Effect.succeed([]),
		delete: () => Effect.void,
		reconcile: () =>
			// oxlint-disable-next-line maple/no-effect-die -- retired tombstone; never declared by new plans
			Effect.die(
				new AcmValidationError({
					message: `${resource.Type} is retired; use native AWS.ACM.CertificateValidation`,
				}),
			),
	})

/** Delete-only tombstones for retired custom ACM resources; remove once every stage deploys past them. */
export const providers = Layer.mergeAll(
	legacyTombstone(LegacyAcmValidationRecord),
	legacyTombstone(LegacyAcmCertificateIssued),
)

/**
 * Resolve the Cloudflare zone by hostname (read, never managed). A missing zone
 * is a misconfigured stack, so it dies.
 */
const resolveCloudflareZoneId = Effect.fn(function* (hostname: string) {
	const accountId = yield* requiredPlain("CLOUDFLARE_ACCOUNT_ID")
	return yield* Cloudflare.Zone.resolveZoneId({ accountId, zone: undefined, hostname }).pipe(
		Effect.catch((cause: Error) =>
			// oxlint-disable-next-line maple/no-effect-die -- stack wiring invariant, see above
			Effect.die(
				new AcmValidationError({
					hostname,
					message: `no Cloudflare zone for ${hostname}: ${cause.message}`,
				}),
			),
		),
	)
})

/** `https://host[:port]/path` to `host`: a load balancer's URL as a CNAME target. */
export const urlHost = (url: string | undefined): string =>
	url !== undefined && URL.canParse(url) ? new URL(url).hostname : ""

/**
 * Proxied CNAME from `hostname` to the host part of `serviceUrl`. `adopt(true)`
 * because the records predate the stack and Cloudflare has no ownership marker.
 */
export const publishProxiedCname = Effect.fn(function* ({
	id,
	hostname,
	serviceUrl,
}: {
	/** Logical id of the record. */
	id: string
	/** The public name, e.g. `ingest.maple.dev`; also selects the zone. */
	hostname: string
	/** The load balancer's URL, scheme and all. */
	serviceUrl: Output.Output<string | undefined>
}) {
	const zoneId = yield* resolveCloudflareZoneId(hostname)
	return yield* Cloudflare.DNS.Record(id, {
		zoneId,
		type: "CNAME",
		name: hostname,
		content: Output.map(serviceUrl, urlHost),
		proxied: true,
	}).pipe(adopt(true))
})

/** ACM returns validation record names fully qualified with a trailing dot; Cloudflare DNS Record wants it stripped. */
const stripTrailingDot = (name: string): string => Str.replace(/\.$/, "")(name)

/**
 * Extract the single DNS validation CNAME for a single-hostname regional certificate via
 * `AWS.ACM.validationRecordsOf`, preserving the trailing-dot normalization expected by
 * `Cloudflare.DNS.Record`.
 */
export const singleValidationRecord = (
	domainValidationOptions: Parameters<typeof AWS.ACM.validationRecordsOf>[0],
): { readonly name: string; readonly content: string } => {
	const records = AWS.ACM.validationRecordsOf(domainValidationOptions)
	const [first] = records
	if (records.length !== 1 || first === undefined) {
		throw new AcmValidationError({
			message: `certificate needs ${records.length} distinct validation records; issueRegionalCertificate publishes one`,
		})
	}
	return {
		name: stripTrailingDot(first.name),
		content: first.value,
	}
}

/**
 * A certificate for an ALB in `region` (an ALB only takes one from its own region), validated
 * through Cloudflare via alchemy's native `dnsValidation: "external"`, `Cloudflare.DNS.Record`,
 * and `AWS.ACM.CertificateValidation`. Returns the ISSUED ARN for the listener.
 *
 * `id` is the certificate's logical id (kept unchanged across the migration) and the prefix of the
 * validation resources (`${id}-validation-record`, `${id}-certificate-validation`). Keeping the
 * `${id}-validation-record` `Cloudflare.DNS.Record` logical id ensures upgrading existing stages
 * never orphans and deletes the physical CNAME ACM needs for renewal.
 */
export const issueRegionalCertificate = Effect.fn(function* ({
	id,
	hostname,
	region,
	tags,
}: {
	id: string
	hostname: string
	region: AwsRegionName
	tags: Record<string, string>
}) {
	const zoneId = yield* resolveCloudflareZoneId(hostname)
	const certificate = yield* AWS.ACM.Certificate(id, {
		domainName: hostname,
		validationMethod: "DNS",
		dnsValidation: "external",
		region,
		tags,
	})
	const validationRecord = Output.map(certificate.domainValidationOptions, singleValidationRecord)
	// Never proxied: the proxy would hide the CNAME target from ACM's validator.
	const record = yield* Cloudflare.DNS.Record(`${id}-validation-record`, {
		zoneId,
		type: "CNAME",
		name: Output.map(validationRecord, (r) => r.name),
		content: Output.map(validationRecord, (r) => r.content),
		proxied: false,
		ttl: 60,
	})
	// Tie CertificateValidation to the published record so issuance polling starts only after DNS lands.
	const validatedArn = Output.all(certificate.certificateArn, record.name).pipe(Output.map(([arn]) => arn))
	const issued = yield* AWS.ACM.CertificateValidation(`${id}-certificate-validation`, {
		certificateArn: validatedArn,
	})
	return issued.certificateArn
})

/** Cloudflare's published edge ranges could not be read, or came back empty. */
export class CloudflareRangesError extends Schema.TaggedError<CloudflareRangesError>()(
	"@maple/infra/CloudflareRangesError",
	{
		message: Schema.String,
		cause: Schema.optionalKey(Schema.Defect()),
	},
) {}

/** AWS's default inbound-rule quota per security group; each range is one rule. */
const SECURITY_GROUP_INBOUND_RULE_LIMIT = 60

/**
 * Cloudflare's IPv4 edge ranges, read at plan time so an origin's security group follows them.
 * An empty list fails the deploy (it would lock every proxied request out), and so does one
 * that would not fit a security group: dropping ranges would block part of Cloudflare's edge.
 */
export const cloudflareIpv4Ranges = ips.listIps({}).pipe(
	Effect.mapError(
		(cause) =>
			new CloudflareRangesError({
				message: `could not read Cloudflare's IP ranges: ${cause.message}`,
				cause,
			}),
	),
	Effect.flatMap((result) => {
		const cidrs = result.ipv4Cidrs ?? []
		if (cidrs.length === 0) {
			return Effect.fail(new CloudflareRangesError({ message: "Cloudflare returned no IPv4 ranges" }))
		}
		if (cidrs.length > SECURITY_GROUP_INBOUND_RULE_LIMIT) {
			return Effect.fail(
				new CloudflareRangesError({
					message: `Cloudflare publishes ${cidrs.length} IPv4 ranges, more than the ${SECURITY_GROUP_INBOUND_RULE_LIMIT} inbound rules a security group allows by default`,
				}),
			)
		}
		return Effect.succeed(cidrs)
	}),
)

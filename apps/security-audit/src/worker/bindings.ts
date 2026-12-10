/**
 * The security-audit Worker's bindings: Postgres (`MapleDb`), the audit log queue producer
 * (`AuditIntakeQueue`), the env-backed ports (`envPorts`, including `SANDBOX`), and the
 * `SecurityAuditWorkflow` handle hosted by this Worker.
 */
import { AuditIntakeQueue, MapleDb } from "@maple/infra/cloudflare"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Context, Effect, Layer } from "effect"
import { AuditEventsQueueProducer, SecurityAuditWorkflowStarter } from "@maple/backend/platform/bindings"
import type { SecurityAuditWorkflowPayload } from "@maple/domain/security-audit"
import { envPorts } from "@maple/backend/platform/env-ports"
import { layerMapleDbConnection } from "@maple/backend/platform/pg-connection-source"
import { queueProducer } from "@maple/backend/platform/queue-producer"
import { securityAuditWorkflowControl } from "../security-audit/workflow-control"

const bindClients = Effect.gen(function* () {
	yield* MapleDb
	return {
		auditEvents: yield* Cloudflare.Queues.WriteQueue(AuditIntakeQueue),
	}
})

type SecurityAuditBindingClients = Effect.Success<typeof bindClients>

export class BoundSecurityAuditClients extends Context.Service<
	BoundSecurityAuditClients,
	SecurityAuditBindingClients
>()("@maple/security-audit-worker/worker/BoundSecurityAuditClients") {
	static readonly layer = Layer.effect(this, bindClients).pipe(
		Layer.provide([Cloudflare.Hyperdrive.ConnectBinding, Cloudflare.Queues.WriteQueueBinding]),
	)
}

export const bindSecurityAuditClients = Effect.service(BoundSecurityAuditClients)

export const SecurityAuditBindingsLive = Layer.mergeAll(
	Cloudflare.Hyperdrive.ConnectBinding,
	Cloudflare.Queues.WriteQueueBinding,
	BoundSecurityAuditClients.layer,
)

export const securityAuditPorts = (
	clients: SecurityAuditBindingClients,
	env: Record<string, unknown>,
	audits: Cloudflare.WorkflowHandle<SecurityAuditWorkflowPayload>,
) =>
	Layer.mergeAll(
		Layer.succeed(SecurityAuditWorkflowStarter, securityAuditWorkflowControl(audits)),
		Layer.succeed(AuditEventsQueueProducer, queueProducer(clients.auditEvents)),
		layerMapleDbConnection(env),
		envPorts(env),
	)

export type SecurityAuditPortsLayer = ReturnType<typeof securityAuditPorts>

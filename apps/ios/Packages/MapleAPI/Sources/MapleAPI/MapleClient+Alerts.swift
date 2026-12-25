import Foundation
import OpenAPIRuntime

extension MapleClient {
	public func alertIncidents(
		status: AlertIncidentStatus? = nil,
		ruleId: String? = nil,
		limit: Int = 20,
		cursor: String? = nil
	) async throws -> Page<AlertIncident> {
		try await mapping {
			let output = try await client.listAlertIncidents(
				.init(query: .init(limit: String(limit), cursor: cursor, status: status, ruleId: ruleId))
			)
			let list = try output.ok.body.json
			return Page(items: list.data, hasMore: list.hasMore, nextCursor: list.nextCursor)
		}
	}

	public func alertIncident(id: String) async throws -> AlertIncident {
		try await mapping {
			try await client.getAlertIncident(.init(path: .init(id: id))).ok.body.json
		}
	}

	public func alertIncidentsPagingMe(limit: Int = 50) async throws -> [AlertIncident] {
		try await mapping {
			let output = try await client.listAlertIncidents(
				.init(query: .init(limit: String(limit), status: .open, paged: .me))
			)
			return try output.ok.body.json.data
		}
	}

	public func alertIncidentEvents(incidentId: String) async throws -> [AlertIncidentEvent] {
		try await mapping {
			try await client.listAlertIncidentEvents(.init(path: .init(id: incidentId))).ok.body.json.data
		}
	}

	public func acknowledgeIncident(id: String) async throws -> AlertIncident {
		try await mapping {
			try await client.acknowledgeAlertIncident(.init(path: .init(id: id))).ok.body.json
		}
	}

	public func unacknowledgeIncident(id: String) async throws -> AlertIncident {
		try await mapping {
			try await client.unacknowledgeAlertIncident(.init(path: .init(id: id))).ok.body.json
		}
	}

	public func resolveIncident(id: String) async throws -> AlertIncident {
		try await mapping {
			try await client.resolveAlertIncident(.init(path: .init(id: id))).ok.body.json
		}
	}

	public func alertRules(limit: Int = 100, cursor: String? = nil) async throws -> Page<AlertRule> {
		try await mapping {
			let output = try await client.listAlertRules(.init(query: .init(limit: String(limit), cursor: cursor)))
			let list = try output.ok.body.json
			return Page(items: list.data, hasMore: list.hasMore, nextCursor: list.nextCursor)
		}
	}

	public func alertRule(id: String) async throws -> AlertRule {
		try await mapping {
			try await client.getAlertRule(.init(path: .init(id: id))).ok.body.json
		}
	}

	/// The rule's recent evaluations, **oldest first** — the order a chart wants.
	/// The server returns newest first; one page is enough for a screen.
	public func alertRuleChecks(
		ruleId: String,
		groupKey: String? = nil,
		since: Date? = nil,
		limit: Int = 100
	) async throws -> [AlertCheck] {
		try await mapping {
			let output = try await client.listAlertRuleChecks(
				.init(
					path: .init(id: ruleId),
					query: .init(
						limit: String(limit),
						groupKey: groupKey,
						since: since.map(ResolvedTimeWindow.format)
					)
				)
			)
			return try output.ok.body.json.data.sorted { $0.timestamp < $1.timestamp }
		}
	}

	public func alertDeliveries(incidentId: String, limit: Int = 50) async throws -> [AlertDelivery] {
		try await mapping {
			let output = try await client.listAlertDeliveries(
				.init(query: .init(limit: String(limit), incidentId: incidentId))
			)
			return try output.ok.body.json.data
		}
	}

	public func anomalyIncidents(
		status: AnomalyIncidentStatus? = nil,
		serviceName: String? = nil,
		window: ResolvedTimeWindow? = nil,
		limit: Int = 20,
		cursor: String? = nil
	) async throws -> Page<AnomalyIncident> {
		try await mapping {
			let output = try await client.listAnomalyIncidents(
				.init(
					query: .init(
						limit: String(limit),
						cursor: cursor,
						status: status,
						serviceName: serviceName,
						// `deployment_env`, not `deployment_environment`: this is the
						// one v2 endpoint that spells the parameter short, and the
						// generated names follow the wire.
						deploymentEnv: environment,
						startTime: window?.startTime,
						endTime: window?.endTime
					)
				)
			)
			let list = try output.ok.body.json
			return Page(items: list.data, hasMore: list.hasMore, nextCursor: list.nextCursor)
		}
	}

	public func anomalyIncident(id: String) async throws -> AnomalyIncident {
		try await mapping {
			try await client.getAnomalyIncident(.init(path: .init(id: id))).ok.body.json
		}
	}

	/// Defaults to the incident's own window server-side.
	public func anomalyIncidentTimeseries(id: String) async throws -> AnomalyIncidentTimeseries {
		try await mapping {
			try await client.getAnomalyIncidentTimeseries(.init(path: .init(id: id))).ok.body.json
		}
	}
}

extension AlertRule {
	/// The one service an incident of this rule is about. A rule scoped to several services runs
	/// once per service and names it in the group key; so does a rule grouped by service. Any other
	/// group key is a span name, an attribute or the like. Nil when there is no single service.
	public func service(forGroup groupKey: String?) -> String? {
		if serviceNames.count == 1 { return serviceNames[0] }
		guard let groupKey, !Self.isUngrouped(groupKey) else { return nil }
		let grouping = effectiveGroupBy
		if serviceNames.contains(groupKey) { return grouping.isEmpty || grouping == ["service.name"] ? groupKey : nil }
		return serviceNames.isEmpty && grouping == ["service.name"] ? groupKey : nil
	}

	/// The grouping behind an incident's group key: the rule's own, or the one a builder query
	/// has switched on in its draft, with the spellings of a service made one.
	private var effectiveGroupBy: [String] {
		if let groupBy, !groupBy.isEmpty { return groupBy }
		guard signalType == .builderQuery, let draft = queryBuilderDraft?.value,
			(draft["addOns"] as? [String: Any])?["groupBy"] as? Bool == true
		else { return [] }
		let keys = (draft["groupBy"] as? [Any])?.compactMap { $0 as? String } ?? []
		return keys.map { ["service", "service_name"].contains($0) ? "service.name" : $0 }
	}

	/// The server labels an ungrouped rule's incident `__total__`.
	private static func isUngrouped(_ groupKey: String?) -> Bool { groupKey == nil || groupKey == "__total__" }

	/// Whether an incident of this rule concerns `service`.
	public func concerns(service: String, groupKey: String?) -> Bool {
		if let named = self.service(forGroup: groupKey) { return named == service }
		// A SQL rule's group column has no name, so a key that reads as the service is taken as it.
		if signalType == .rawQuery, groupKey == service { return true }
		if serviceNames.isEmpty { return Self.isUngrouped(groupKey) && !excludeServiceNames.contains(service) }
		return serviceNames.contains(service)
	}
}

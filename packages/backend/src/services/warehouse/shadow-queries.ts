// US production only. Aggregate trace rows by completion minute. The worker supplies
// neither SQL nor filters. Warehouse macros bind the authorized org and time range.
// Ownership never depends on which parent rows are inside the bounded scan.
// Parent information only enriches a child already assigned to its completion minute.
// Both channels support spans up to one hour. Discard completed history before
// building the parent join so a minute read does not hash an hour of traffic.
const completionWindow = `Timestamp >= $__startTime - INTERVAL 3600 SECOND
          AND Timestamp < $__endTime
          AND Duration <= 3600000000000
          AND toUnixTimestamp64Nano(Timestamp) + toInt64(Duration) >= toInt64(toUnixTimestamp($__startTime)) * 1000000000`
// Read only timestamp, duration and service to find older candidates. The
// trace sort key starts with OrgId, ServiceName and toStartOfFiveMinutes(Timestamp).
// Restrict wide attribute reads to those buckets and current traffic. Keep
// the exact predicate outside IN to reject unrelated spans in the same bucket.
// Parents finishing after the requested window can still enrich their children.
const spanWindow = `${completionWindow}
          AND (Timestamp >= $__startTime OR (ServiceName, toStartOfFiveMinutes(Timestamp)) IN (
              SELECT DISTINCT ServiceName, toStartOfFiveMinutes(Timestamp)
              FROM traces
              WHERE $__orgFilter AND ${completionWindow} AND Timestamp < $__startTime
          ))`

export const shadowQueries = {
	traces: `WITH scoped AS (
        SELECT TraceId AS tid, SpanId AS sid, ParentSpanId AS parent_id,
               ServiceName AS svc, cityHash64(SpanName) AS op_key, Duration AS ns,
               toUnixTimestamp64Nano(Timestamp) + toInt64(Duration) AS finished,
               StatusCode AS code
        FROM traces
        WHERE $__orgFilter AND ${spanWindow}
          AND coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''),
              ResourceAttributes['deployment.environment']) = 'production'
    ), linked AS (
        SELECT intDiv(c.finished, 60000000000)*60 AS ts,
               c.svc AS callee, ifNull(p.svc, '') AS caller, c.op_key AS opname, c.ns AS duration_ns,
               c.code AS status, ifNull(p.code, '') AS parent_code,
               c.parent_id = '' OR (ifNull(p.sid, '') != '' AND c.svc != p.svc) AS entry,
               c.tid AS trace_key
        FROM scoped AS c LEFT ANY JOIN scoped AS p
          ON c.tid = p.tid AND c.parent_id = p.sid
    ), expanded AS (
        SELECT ts, trace_key, duration_ns, status, parent_code,
               arrayJoin(arrayConcat([(callee,toUInt8(entry),toUInt64(0),''),
                                      (callee,toUInt8(entry),opname,'')]
        , if(entry AND caller!='' AND caller!=callee,
             [(caller,toUInt8(2),opname,callee)], []))) AS item
        FROM linked
        WHERE ts >= toUnixTimestamp($__startTime) AND ts < toUnixTimestamp($__endTime)
    ), grouped AS (
        SELECT ts, item.1 AS service, item.2 AS entry, item.3 AS op, item.4 AS peer,
               count() AS n, uniqExact(trace_key) AS nt,
               quantileExactInclusive(0.9)(duration_ns) / 1000000000 AS latency,
               countIf(status IN ('Ok','Unset','Error')) AS known,
               countIf(status = 'Error') AS errors,
               if(countIf(parent_code IN ('Ok','Unset','Error')) = count(),
                  toInt64(countIf(parent_code = 'Error' AND status = 'Error')), -1) AS joint
        FROM expanded
        GROUP BY ts, service, entry, op, peer
    )
    SELECT groupArray(tuple(ts, service, entry, toString(op), n, nt, latency,
                            known, errors, joint, peer)) AS series
    FROM grouped GROUP BY cityHash64(ts, service, entry, op) % 80`,
	context: `WITH scoped AS (
        SELECT intDiv(toUnixTimestamp64Nano(Timestamp)+toInt64(Duration),60000000000)*60 AS ts,
               ServiceName AS svc, TraceId AS tid,SpanName AS opname,SpanAttributes['http.route'] AS template, Duration AS ns,
               if(SpanKind='Server','http','database') AS channel,
               toUInt16OrZero(if(SpanAttributes['http.response.status_code']!='',
                   SpanAttributes['http.response.status_code'],SpanAttributes['http.status_code'])) AS http,
               StatusCode AS code
        FROM traces
        WHERE $__orgFilter AND ${spanWindow}
          AND coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''),
              ResourceAttributes['deployment.environment']) = 'production'
          AND ((SpanKind='Server' AND ParentSpanId='') OR
               (SpanKind='Client' AND (SpanAttributes['db.system.name']!='' OR SpanAttributes['db.system']!='')))
    ),
g AS (SELECT ts,svc,arrayJoin(arrayConcat([tuple(channel,'','')],if(channel='http' AND template!='' AND http BETWEEN 100 AND 599,[tuple('route','',toString(cityHash64(template)))],[]),if(channel='http' AND http BETWEEN 100 AND 599,[tuple('op',if(opname='','',toString(cityHash64(opname))),if(template='','',toString(cityHash64(template))))],[]))) AS op,
count() AS n,uniqExact(tid) AS nt,countIf(if(channel='http',http BETWEEN 500 AND 599,code='Error')) AS f,countIf(http BETWEEN 400 AND 499) AS r,countIf(ns>=1000000000) AS tail,quantileExactInclusive(0.9)(ns)/1000000000 AS p90,max(ns)/1000000000 AS peak,countIf(ns>=200000000) AS slow,countIf(if(channel='http',http BETWEEN 100 AND 599,code IN ('Ok','Unset','Error'))) AS known,uniqExactIf(tid,if(channel='http',http BETWEEN 500 AND 599,code='Error')) AS failed
FROM scoped WHERE ts>=toUnixTimestamp($__startTime) AND ts<toUnixTimestamp($__endTime)
GROUP BY ts,svc,op)
SELECT groupArray(tuple(ts,svc,op.1,op.2,op.3,n,nt,f,r,tail,p90,peak,slow,known,failed)) AS series FROM g GROUP BY cityHash64(ts,svc,op.1,op.2,op.3)%80`,
} as const

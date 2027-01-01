-- === v2 ===
-- @@ 2,2
+-- projectRevision: 0d3c004e5b20b6c7055934e4dd054957b8d49094df79f97db9055de0bee4267a
+-- localSchemaVersion: 2
-- @@ 101,0
+CREATE TABLE IF NOT EXISTS error_fingerprints_minutely (
+    OrgId LowCardinality(String),
+    Minute DateTime,
+    FingerprintHash UInt64,
+    ServiceName SimpleAggregateFunction(anyLast, String),
+    ExceptionType SimpleAggregateFunction(anyLast, String),
+    ExceptionMessage SimpleAggregateFunction(anyLast, String),
+    ErrorLabel SimpleAggregateFunction(anyLast, String),
+    TopFrame SimpleAggregateFunction(anyLast, String),
+    OccurrenceCount SimpleAggregateFunction(sum, UInt64),
+    FirstSeen SimpleAggregateFunction(min, DateTime),
+    LastSeen SimpleAggregateFunction(max, DateTime)
+)
+ENGINE = AggregatingMergeTree
+PARTITION BY toYYYYMM(Minute)
+ORDER BY (OrgId, Minute, FingerprintHash)
+TTL Minute + INTERVAL 90 DAY;
+
-- @@ 780,72
+SELECT
-- @@ 853,1
+          Timestamp,
-- @@ 858,6
+          DeploymentEnv,
+          ExceptionType,
+          ExceptionMessage,
+          ExceptionStacktrace,
+          TopFrame,
+          FingerprintHash,
-- @@ 866,3
+          ErrorLabel
+        FROM error_events;
-- @@ 960,0
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS error_fingerprints_minutely_mv TO error_fingerprints_minutely AS
+SELECT
+          OrgId,
+          toStartOfMinute(Timestamp) AS Minute,
+          FingerprintHash,
+          anyLast(ServiceName) AS ServiceName,
+          anyLast(ExceptionType) AS ExceptionType,
+          anyLast(ExceptionMessage) AS ExceptionMessage,
+          anyLast(ErrorLabel) AS ErrorLabel,
+          anyLast(TopFrame) AS TopFrame,
+          count() AS OccurrenceCount,
+          min(Timestamp) AS FirstSeen,
+          max(Timestamp) AS LastSeen
+        FROM error_events
+        GROUP BY OrgId, Minute, FingerprintHash;
-- === v3 ===
-- @@ 2,2
+-- projectRevision: 1cae45c53763c56d990888ed6722a709f9415b4754faa801f8ebcfaba904e858
+-- localSchemaVersion: 3
-- @@ 444,0
+CREATE TABLE IF NOT EXISTS service_map_edges_hourly_ingest (
+    OrgId LowCardinality(String),
+    Hour DateTime,
+    SourceService LowCardinality(String),
+    TargetService String,
+    DeploymentEnv LowCardinality(String),
+    CallCount UInt64,
+    ErrorCount UInt64,
+    DurationSumMs Float64,
+    MaxDurationMs Float64,
+    SampledSpanCount UInt64,
+    UnsampledSpanCount UInt64,
+    SampleRateSum Float64
+)
+ENGINE = Null;
+
-- @@ 798,1
+WITH
+          arrayFirstIndex(n -> n = 'exception', EventsName) AS _ei,
+          if(_ei > 0, EventsAttributes[_ei]['exception.type'], '') AS _exType,
+          if(_ei > 0, EventsAttributes[_ei]['exception.message'], StatusMessage) AS _exMsg,
+          if(_ei > 0, EventsAttributes[_ei]['exception.stacktrace'], '') AS _exStack,
+          arraySlice(
+            arrayFilter(
+              line -> match(line, ':[0-9]+|line [0-9]+'),
+              splitByChar('\n', _exStack)
+            ),
+            1, 3
+          ) AS _rawFrames,
+          arrayMap(
+            line -> replaceRegexpAll(line, ':[0-9]+|line [0-9]+|0x[0-9a-fA-F]+', ''),
+            _rawFrames
+          ) AS _topFrames,
+          if(length(_topFrames) > 0, _topFrames[1], '') AS _topFrame,
+          arrayStringConcat(_topFrames, '\n') AS _fpFrames,
+          -- JSON detection (only consulted when _fpFrames = '')
+          isValidJSON(StatusMessage) AS _isJson,
+          _isJson AND JSONType(StatusMessage) = 'Object' AS _isJsonObj,
+          -- General, KEY-NAME-AGNOSTIC canonical signature: iterate ALL top-level
+          -- keys, redact volatile tokens (long hex / numbers) in each raw value, then
+          -- sort by "key=value" so key order & whitespace don't matter. No assumption
+          -- about which keys exist — works for any producer's JSON shape. (Nested
+          -- objects are hashed as their raw substring; only top-level is canonicalized.)
+          arrayStringConcat(
+            arraySort(
+              arrayMap(
+                kv -> concat(kv.1, '=', replaceRegexpAll(kv.2, '[0-9a-fA-F]{8,}|[0-9]+', '#')),
+                JSONExtractKeysAndValuesRaw(StatusMessage)
+              )
+            ),
+            '|'
+          ) AS _jsonSig,
+          -- Fold into the existing fallback hash slot. Non-JSON path is unchanged.
+          multiIf(
+            _fpFrames != '', '',
+            _isJsonObj,      _jsonSig,
+            replaceRegexpAll(substring(StatusMessage, 1, 200), '[0-9a-fA-F]{8,}|[0-9]+', '#')
+          ) AS _msgFallback,
+          -- Display-only, best-effort human label (decoupled from the fingerprint:
+          -- many labels may map to one hash). The broad key list here is a DISPLAY
+          -- heuristic only; the fingerprint above makes no key-name assumption.
+          multiIf(
+            JSONExtractString(StatusMessage, 'title')   != '', JSONExtractString(StatusMessage, 'title'),
+            JSONExtractString(StatusMessage, 'message') != '', JSONExtractString(StatusMessage, 'message'),
+            JSONExtractString(StatusMessage, 'error')   != '', JSONExtractString(StatusMessage, 'error'),
+            JSONExtractString(StatusMessage, '_tag')    != '', JSONExtractString(StatusMessage, '_tag'),
+            JSONExtractString(StatusMessage, 'reason')  != '', JSONExtractString(StatusMessage, 'reason'),
+            JSONExtractString(StatusMessage, 'name')    != '', JSONExtractString(StatusMessage, 'name'),
+            JSONExtractString(StatusMessage, 'type')    != '', extract(JSONExtractString(StatusMessage, 'type'), '([^/]+)$'),
+            'JSON error'
+          ) AS _jsonLabel,
+          multiIf(
+            StatusMessage = '', 'Unknown Error',
+            position(StatusMessage, '{ readonly') = 1 OR position(StatusMessage, '└─') > 0,
+              if(
+                extract(StatusMessage, 'readonly (\\w+)') != '',
+                concat('Schema parse error: ', extract(StatusMessage, 'readonly (\\w+)')),
+                'Schema parse error'
+              ),
+            _isJsonObj OR position(StatusMessage, '[') = 1, _jsonLabel,
+            left(StatusMessage, multiIf(
+              position(StatusMessage, ': ')  > 3, toInt64(position(StatusMessage, ': '))  - 1,
+              position(StatusMessage, ' (')  > 3, toInt64(position(StatusMessage, ' (')) - 1,
+              position(StatusMessage, '\n') > 3, toInt64(position(StatusMessage, '\n')) - 1,
+              least(toInt64(length(StatusMessage)), 150)
+            ))
+          ) AS _statusLabel,
+          if(_exType != '', _exType, _statusLabel) AS _errorLabel
+        SELECT
-- @@ 800,1
+          toDateTime(Timestamp) AS Timestamp,
-- @@ 805,6
+          ResourceAttributes['deployment.environment'] AS DeploymentEnv,
+          _exType AS ExceptionType,
+          _exMsg AS ExceptionMessage,
+          _exStack AS ExceptionStacktrace,
+          _topFrame AS TopFrame,
+          cityHash64(OrgId, ServiceName, _exType, _fpFrames, _msgFallback) AS FingerprintHash,
-- @@ 813,2
+          _errorLabel AS ErrorLabel
+        FROM traces
+        WHERE StatusCode = 'Error';
-- @@ 1194,0
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS service_map_edges_hourly_ingest_mv TO service_map_edges_hourly AS
+SELECT
+          OrgId,
+          Hour,
+          SourceService,
+          TargetService,
+          DeploymentEnv,
+          CallCount,
+          ErrorCount,
+          DurationSumMs,
+          MaxDurationMs,
+          SampledSpanCount,
+          UnsampledSpanCount,
+          SampleRateSum
+        FROM service_map_edges_hourly_ingest;
-- === v4 ===
-- @@ 2,2
+-- projectRevision: 27015e7036e9cacaa5156bcc10a3aead96cb4fa2fcb7c615c272c691f2cbf54a
+-- localSchemaVersion: 4
-- @@ 813,0
+CREATE TABLE IF NOT EXISTS web_events (
+    OrgId LowCardinality(String),
+    Timestamp DateTime64(9),
+    SessionId String,
+    Seq UInt32,
+    Kind LowCardinality(String),
+    EventName String,
+    Host LowCardinality(String),
+    PagePath String,
+    Url String,
+    Attributes Map(String, String),
+    INDEX idx_event_name EventName TYPE set(64) GRANULARITY 4
+)
+ENGINE = MergeTree
+PARTITION BY toDate(Timestamp)
+ORDER BY (OrgId, Timestamp, SessionId, Seq)
+TTL toDate(Timestamp) + INTERVAL 30 DAY;
+
-- @@ 1663,0
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS web_events_mv TO web_events AS
+SELECT
+          OrgId,
+          Timestamp,
+          SessionId,
+          Seq,
+          Type AS Kind,
+          if(Type = 'navigation', '$pageview', Message) AS EventName,
+          domain(Url) AS Host,
+          path(Url) AS PagePath,
+          Url,
+          Attributes
+        FROM session_events
+        WHERE Type IN ('navigation', 'custom');
-- === v5 ===
-- @@ 2,2
+-- projectRevision: 3bf63ab19fcba1a20ebaf6a97b49acfc2ecf00f1589c11438349bb87d21f77b7
+-- localSchemaVersion: 5
-- @@ 536,0
+CREATE TABLE IF NOT EXISTS service_overview_minutely (
+    OrgId LowCardinality(String),
+    Minute DateTime,
+    ServiceName LowCardinality(String),
+    DeploymentEnv LowCardinality(String),
+    ServiceNamespace LowCardinality(String),
+    CommitSha LowCardinality(String),
+    SpanCount SimpleAggregateFunction(sum, UInt64),
+    EstimatedSpanCount SimpleAggregateFunction(sum, Float64),
+    ErrorCount SimpleAggregateFunction(sum, UInt64),
+    EstimatedErrorCount SimpleAggregateFunction(sum, Float64),
+    DurationSum SimpleAggregateFunction(sum, Float64),
+    DurationQuantiles AggregateFunction(quantilesTDigest(0.5, 0.95, 0.99), UInt64),
+    FirstSeen SimpleAggregateFunction(min, DateTime),
+    ApdexSatisfiedCount SimpleAggregateFunction(sum, UInt64),
+    ApdexToleratingCount SimpleAggregateFunction(sum, UInt64)
+)
+ENGINE = AggregatingMergeTree
+PARTITION BY toDate(Minute)
+ORDER BY (OrgId, ServiceName, Minute, DeploymentEnv, ServiceNamespace, CommitSha)
+TTL toDate(Minute) + INTERVAL 90 DAY;
+
-- @@ 1385,0
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS service_overview_minutely_mv TO service_overview_minutely AS
+SELECT
+          OrgId,
+          toStartOfMinute(toDateTime(Timestamp)) AS Minute,
+          ServiceName,
+          ResourceAttributes['deployment.environment'] AS DeploymentEnv,
+          ResourceAttributes['service.namespace'] AS ServiceNamespace,
+          ResourceAttributes['deployment.commit_sha'] AS CommitSha,
+          count() AS SpanCount,
+          sum(SampleRate) AS EstimatedSpanCount,
+          countIf(StatusCode = 'Error') AS ErrorCount,
+          sumIf(SampleRate, StatusCode = 'Error') AS EstimatedErrorCount,
+          sum(toFloat64(Duration)) AS DurationSum,
+          quantilesTDigestState(0.5, 0.95, 0.99)(Duration) AS DurationQuantiles,
+          min(toDateTime(Timestamp)) AS FirstSeen,
+          countIf(StatusCode != 'Error' AND Duration < 500000000) AS ApdexSatisfiedCount,
+          countIf(StatusCode != 'Error' AND Duration >= 500000000 AND Duration < 2000000000) AS ApdexToleratingCount
+        FROM traces
+        WHERE SpanKind IN ('Server', 'Consumer') OR ParentSpanId = ''
+        GROUP BY OrgId, Minute, ServiceName, DeploymentEnv, ServiceNamespace, CommitSha;
-- === v6 ===
-- @@ 2,2
+-- projectRevision: 4f1aaee422dbfba94513ed400e545accd644903b21a26dd240fb62c25d6bb101
+-- localSchemaVersion: 6
-- @@ 866,0
+          -- Redact every volatile token a frame line can carry. The last two
+          -- alternatives (long hex runs, 6+ digit runs) mirror the _msgFallback
+          -- redaction: a trace/span id or request id embedded in the first stack
+          -- line otherwise splits one bug into one issue per occurrence.
-- @@ 867,1
+            line -> replaceRegexpAll(line, ':[0-9]+|line [0-9]+|0x[0-9a-fA-F]+|[0-9a-fA-F]{8,}|[0-9]{6,}', ''),
-- @@ 924,1
+          if(_exType != '', _exType, _statusLabel) AS _errorLabel,
+          -- Both semconv spellings; the current key wins when both are present.
+          toUInt16OrZero(
+            if(
+              SpanAttributes['http.response.status_code'] != '',
+              SpanAttributes['http.response.status_code'],
+              SpanAttributes['http.status_code']
+            )
+          ) AS _httpStatus
-- @@ 942,1
+        WHERE StatusCode = 'Error'
+          -- Client-side runtimes (notably the native Cloudflare Workers
+          -- observability) mark ANY non-2xx fetch span as Error, so 404s from bot
+          -- traffic arrived here as unlabelled "Unknown Error" issues. Drop a
+          -- span only when all three hold: 4xx, no exception event, and no
+          -- exception type. 5xx and anything carrying an exception still count,
+          -- and SpanKind is deliberately not consulted — these are Client spans.
+          AND NOT (
+            _httpStatus >= 400 AND _httpStatus < 500
+            AND _ei = 0
+            AND _exType = ''
+          );
-- @@ 957,0
+          -- Redact every volatile token a frame line can carry. The last two
+          -- alternatives (long hex runs, 6+ digit runs) mirror the _msgFallback
+          -- redaction: a trace/span id or request id embedded in the first stack
+          -- line otherwise splits one bug into one issue per occurrence.
-- @@ 958,1
+            line -> replaceRegexpAll(line, ':[0-9]+|line [0-9]+|0x[0-9a-fA-F]+|[0-9a-fA-F]{8,}|[0-9]{6,}', ''),
-- @@ 1015,1
+          if(_exType != '', _exType, _statusLabel) AS _errorLabel,
+          -- Both semconv spellings; the current key wins when both are present.
+          toUInt16OrZero(
+            if(
+              SpanAttributes['http.response.status_code'] != '',
+              SpanAttributes['http.response.status_code'],
+              SpanAttributes['http.status_code']
+            )
+          ) AS _httpStatus
-- @@ 1033,1
+        WHERE StatusCode = 'Error'
+          -- Client-side runtimes (notably the native Cloudflare Workers
+          -- observability) mark ANY non-2xx fetch span as Error, so 404s from bot
+          -- traffic arrived here as unlabelled "Unknown Error" issues. Drop a
+          -- span only when all three hold: 4xx, no exception event, and no
+          -- exception type. 5xx and anything carrying an exception still count,
+          -- and SpanKind is deliberately not consulted — these are Client spans.
+          AND NOT (
+            _httpStatus >= 400 AND _httpStatus < 500
+            AND _ei = 0
+            AND _exType = ''
+          );
-- === v7 ===
-- @@ 2,2
+-- projectRevision: 73f8f3249a508cd05598289b67b3773a049e38db0302efa6aa9e45e3501d2182
+-- localSchemaVersion: 7
-- @@ 72,1
+    ErrorLabel String,
+    ServiceVersion LowCardinality(String)
-- @@ 94,1
+    ErrorLabel String,
+    ServiceVersion LowCardinality(String)
-- @@ 112,1
+    LastSeen SimpleAggregateFunction(max, DateTime),
+    ServiceVersions SimpleAggregateFunction(groupUniqArrayArray, Array(String))
-- @@ 859,0
+          -- Frame lines are matched by SHAPE, not by "contains :NUMBER". The old
+          -- rule accepted any line with a colon-digit, which let non-frame lines
+          -- in: Drizzle's `params: <row values>` line, and the `Type: message`
+          -- header (`Code: 62`, `position 1628`, embedded timestamps). Row values
+          -- and message text then entered the hash and split one bug into
+          -- thousands of issues — 23,035 fingerprints for six real
+          -- AnomalyPersistenceError call sites, 15,051 for thirteen DatabaseError
+          -- ones.
+          --
+          -- The pattern is rendered from FRAME_LINE_PATTERN in fingerprint.ts,
+          -- as is every redaction below. They used to be hand-copied here, which
+          -- let the reference implementation the tests exercise drift away from
+          -- the SQL that actually runs, silently.
-- @@ 861,1
+              line -> match(line, '^[ \\t]*at |^[ \\t]*File "|^[ \\t]+from [^ ]+:[0-9]+|^[^ \\t@]+@[^ \\t]*:[0-9]+|^[ \\t]+[^ \\t]+\\.(go|rs):[0-9]+'),
-- @@ 866,4
+          -- Redact every volatile token a frame line can carry: the URL origin
+          -- (so preview hosts share one fingerprint), Vite's 8-char bundle
+          -- content hash (so a deploy does not re-split every triaged browser and
+          -- Worker issue), then line numbers, hex pointers and long id runs. See
+          -- FRAME_REDACTIONS for the order and the reasoning.
-- @@ 871,1
+            line -> replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(line, 'https?://[^/ )]+', ''), '-[A-Za-z0-9_-]{8}\\.js', '.js'), '-[A-Za-z0-9_-]{8}\\.css', '.css'), ':[0-9]+|line [0-9]+|0x[0-9a-fA-F]+|[0-9a-fA-F]{8,}|[0-9]{6,}', ''),
-- @@ 876,1
+          -- JSON detection for the message signature below.
-- @@ 893,1
+          -- The message signature is folded in ALWAYS, not only when there are no
+          -- frames. Bundled runtimes minify every module into one file, so the top
+          -- three frames of a Worker error are `toDatabaseError (worker.js)` for
+          -- every failing query alike: on frames alone, 25 distinct DatabaseError
+          -- bugs (316k occurrences) collapse into a single issue. The signature
+          -- restores that discrimination, and it cannot reinflate cardinality the
+          -- way a raw prefix would because everything variable is redacted first:
+          -- emails, URL origins, home directories, query strings, quoted values,
+          -- then ids and every digit run. See MSG_TEXT_REDACTIONS for the order,
+          -- what is deliberately kept, and the one residual it cannot reach.
-- @@ 895,4
+            _isJsonObj, _jsonSig,
+            substringUTF8(
+              replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(substringUTF8(StatusMessage, 1, 400), '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '\'[^\' ]*/[^\' ]*\'|\'[^\' ]{25,}\'', '\'#\''), '"[^" ]*/[^" ]*"|"[^" ]{25,}"', '"#"'), '`[^` ]*/[^` ]*`|`[^` ]{25,}`', '`#`'), '[0-9a-fA-F-]{6,}|[0-9]+', '#'),
+              1, 120
+            )
+          ) AS _msgSig,
-- @@ 949,1
+          cityHash64(OrgId, ServiceName, _exType, _fpFrames, _msgSig) AS FingerprintHash,
-- @@ 952,1
+          _errorLabel AS ErrorLabel,
+          ResourceAttributes['service.version'] AS ServiceVersion
-- @@ 973,0
+          -- Frame lines are matched by SHAPE, not by "contains :NUMBER". The old
+          -- rule accepted any line with a colon-digit, which let non-frame lines
+          -- in: Drizzle's `params: <row values>` line, and the `Type: message`
+          -- header (`Code: 62`, `position 1628`, embedded timestamps). Row values
+          -- and message text then entered the hash and split one bug into
+          -- thousands of issues — 23,035 fingerprints for six real
+          -- AnomalyPersistenceError call sites, 15,051 for thirteen DatabaseError
+          -- ones.
+          --
+          -- The pattern is rendered from FRAME_LINE_PATTERN in fingerprint.ts,
+          -- as is every redaction below. They used to be hand-copied here, which
+          -- let the reference implementation the tests exercise drift away from
+          -- the SQL that actually runs, silently.
-- @@ 975,1
+              line -> match(line, '^[ \\t]*at |^[ \\t]*File "|^[ \\t]+from [^ ]+:[0-9]+|^[^ \\t@]+@[^ \\t]*:[0-9]+|^[ \\t]+[^ \\t]+\\.(go|rs):[0-9]+'),
-- @@ 980,4
+          -- Redact every volatile token a frame line can carry: the URL origin
+          -- (so preview hosts share one fingerprint), Vite's 8-char bundle
+          -- content hash (so a deploy does not re-split every triaged browser and
+          -- Worker issue), then line numbers, hex pointers and long id runs. See
+          -- FRAME_REDACTIONS for the order and the reasoning.
-- @@ 985,1
+            line -> replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(line, 'https?://[^/ )]+', ''), '-[A-Za-z0-9_-]{8}\\.js', '.js'), '-[A-Za-z0-9_-]{8}\\.css', '.css'), ':[0-9]+|line [0-9]+|0x[0-9a-fA-F]+|[0-9a-fA-F]{8,}|[0-9]{6,}', ''),
-- @@ 990,1
+          -- JSON detection for the message signature below.
-- @@ 1007,1
+          -- The message signature is folded in ALWAYS, not only when there are no
+          -- frames. Bundled runtimes minify every module into one file, so the top
+          -- three frames of a Worker error are `toDatabaseError (worker.js)` for
+          -- every failing query alike: on frames alone, 25 distinct DatabaseError
+          -- bugs (316k occurrences) collapse into a single issue. The signature
+          -- restores that discrimination, and it cannot reinflate cardinality the
+          -- way a raw prefix would because everything variable is redacted first:
+          -- emails, URL origins, home directories, query strings, quoted values,
+          -- then ids and every digit run. See MSG_TEXT_REDACTIONS for the order,
+          -- what is deliberately kept, and the one residual it cannot reach.
-- @@ 1009,4
+            _isJsonObj, _jsonSig,
+            substringUTF8(
+              replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(substringUTF8(StatusMessage, 1, 400), '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '\'[^\' ]*/[^\' ]*\'|\'[^\' ]{25,}\'', '\'#\''), '"[^" ]*/[^" ]*"|"[^" ]{25,}"', '"#"'), '`[^` ]*/[^` ]*`|`[^` ]{25,}`', '`#`'), '[0-9a-fA-F-]{6,}|[0-9]+', '#'),
+              1, 120
+            )
+          ) AS _msgSig,
-- @@ 1063,1
+          cityHash64(OrgId, ServiceName, _exType, _fpFrames, _msgSig) AS FingerprintHash,
-- @@ 1066,1
+          _errorLabel AS ErrorLabel,
+          ResourceAttributes['service.version'] AS ServiceVersion
-- @@ 1093,1
+          max(Timestamp) AS LastSeen,
+          -- Distinct builds, not a sample: see ServiceVersions on the datasource.
+          groupUniqArray(ServiceVersion) AS ServiceVersions
-- === v8 ===
-- @@ 2,2
+-- projectRevision: bb7da950a3a65af75fcf627bf4ed0436308c98fee86906048b05b6d40d9f7534
+-- localSchemaVersion: 8
-- @@ 877,1
+              line -> match(line, '^[ \\t]*at |^[ \\t]*File "|^[ \\t]+from [^ ]+:[0-9]+|^[^ \\t@]+@[^ \\t]*:[0-9]+|^[ \\t]+[^ \\t]+\\.(go|rs):[0-9]+|^[0-9]+ +\\S.* +0x[0-9a-fA-F]+'),
-- @@ 1017,1
+              line -> match(line, '^[ \\t]*at |^[ \\t]*File "|^[ \\t]+from [^ ]+:[0-9]+|^[^ \\t@]+@[^ \\t]*:[0-9]+|^[ \\t]+[^ \\t]+\\.(go|rs):[0-9]+|^[0-9]+ +\\S.* +0x[0-9a-fA-F]+'),
-- === v9 ===
-- @@ 2,2
+-- projectRevision: 3773cd0bfa79483773ada07c70c9fa5571688ceecfb1fd5839c33c4251b7f979
+-- localSchemaVersion: 9
-- @@ 122,16
-- @@ 739,4
+    ResourceAttributes Map(LowCardinality(String), String)
-- @@ 1154,14
-- @@ 1192,0
+          AND length(AttributeValue) <= 128
+          AND NOT (length(AttributeValue) > 4 AND match(AttributeValue, '^[0-9]+([.][0-9]+)?$'))
+          AND NOT match(AttributeKey, '(_id|[.]id|Id|_ns)$')
+          AND AttributeKey NOT LIKE 'http.request.header.%'
+          AND AttributeKey NOT LIKE 'http.response.header.%'
-- @@ 1231,0
+          AND length(AttributeValue) <= 128
+          AND NOT (length(AttributeValue) > 4 AND match(AttributeValue, '^[0-9]+([.][0-9]+)?$'))
+          AND NOT match(AttributeKey, '(_id|[.]id|Id|_ns)$')
+          AND AttributeKey NOT LIKE 'http.request.header.%'
+          AND AttributeKey NOT LIKE 'http.response.header.%'
-- @@ 1701,1
+        -- 'traces.span.metrics.calls' is the name the collector actually emits:
+        -- spanmetricsconnector output is namespaced by the pipeline it is attached
+        -- to. Without it this MV matched nothing and the target sat at 0 rows since
+        -- it was created, while ~880k rows / 2 days of the real counter flowed past
+        -- into metrics_sum and every read fell back to the raw window-function scan
+        -- (~7s p95 -- see queries/metrics.ts). Keep this list in sync with
+        -- SPAN_METRICS_CALLS_NAMES on the read side.
+        WHERE MetricName IN ('span.metrics.calls', 'calls', 'traces.span.metrics.calls') AND IsMonotonic
-- @@ 1718,4
+          ResourceAttributes
-- @@ 1781,0
+          AND length(AttributeValue) <= 128
+          AND NOT (length(AttributeValue) > 4 AND match(AttributeValue, '^[0-9]+([.][0-9]+)?$'))
+          AND NOT match(AttributeKey, '(_id|[.]id|Id|_ns)$')
+          AND AttributeKey NOT LIKE 'http.request.header.%'
+          AND AttributeKey NOT LIKE 'http.response.header.%'
-- @@ 1807,0
+          AND length(AttributeValue) <= 128
+          AND NOT (length(AttributeValue) > 4 AND match(AttributeValue, '^[0-9]+([.][0-9]+)?$'))
+          AND NOT match(AttributeKey, '(_id|[.]id|Id|_ns)$')
+          AND AttributeKey NOT LIKE 'http.request.header.%'
+          AND AttributeKey NOT LIKE 'http.response.header.%'
-- === v10 ===
-- @@ 2,2
+-- projectRevision: 5b4c3a0d3aa0962b062689605ad5cf075f47403df04e851ce58133f16fc692e3
+-- localSchemaVersion: 10
-- @@ 953,1
+          coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv,
-- @@ 1093,1
+          coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv,
-- @@ 1172,1
+          coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv,
-- @@ 1280,1
+            coalesce(nullIf(SpanAttributes['messaging.destination.name'], ''), SpanAttributes['messaging.destination']) != '' OR SpanAttributes['messaging.system'] != '', 'messaging',
-- @@ 1285,1
+            coalesce(nullIf(SpanAttributes['messaging.destination.name'], ''), SpanAttributes['messaging.destination']) != '' OR SpanAttributes['messaging.system'] != '', SpanAttributes['messaging.system'],
-- @@ 1290,2
+            coalesce(nullIf(SpanAttributes['messaging.destination.name'], ''), SpanAttributes['messaging.destination']) != '' OR SpanAttributes['messaging.system'] != '',
+              if(coalesce(nullIf(SpanAttributes['messaging.destination.name'], ''), SpanAttributes['messaging.destination']) != '', coalesce(nullIf(SpanAttributes['messaging.destination.name'], ''), SpanAttributes['messaging.destination']), SpanAttributes['messaging.system']),
-- @@ 1300,1
+          coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv,
-- @@ 1314,1
+            OR coalesce(nullIf(SpanAttributes['messaging.destination.name'], ''), SpanAttributes['messaging.destination']) != ''
-- @@ 1333,1
+          coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv
-- @@ 1345,1
+          coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv,
-- @@ 1366,1
+          coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv,
-- @@ 1431,1
+          coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv
-- @@ 1456,1
+          coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv,
-- @@ 1472,1
+          coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv,
-- @@ 1493,1
+          coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv,
-- @@ 1517,1
+          coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv,
-- @@ 1529,1
+          coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv,
-- @@ 1727,1
+          coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv,
-- @@ 1809,1
+          coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv,
-- === v11 ===
-- @@ 2,2
+-- projectRevision: ed74788ef292834069e0ea6ee3b22d68fc604fb66cb54d2d551db67ce8d20b3a
+-- localSchemaVersion: 11
-- @@ 122,0
+CREATE TABLE IF NOT EXISTS identity_links (
+    OrgId LowCardinality(String),
+    VisitorId String,
+    UserId String,
+    FirstSeen SimpleAggregateFunction(min, DateTime64(9))
+)
+ENGINE = AggregatingMergeTree
+PARTITION BY tuple()
+ORDER BY (OrgId, VisitorId, UserId)
+TTL toDate(FirstSeen) + INTERVAL 365 DAY;
+
-- @@ 321,0
+CREATE TABLE IF NOT EXISTS product_events (
+    OrgId LowCardinality(String),
+    Timestamp DateTime64(9),
+    Source LowCardinality(String) DEFAULT 'browser',
+    SessionId String DEFAULT '',
+    Seq UInt32 DEFAULT 0,
+    VisitorId String DEFAULT '',
+    UserId String DEFAULT '',
+    GroupId String DEFAULT '',
+    Kind LowCardinality(String),
+    EventName String,
+    Host LowCardinality(String) DEFAULT '',
+    PagePath String DEFAULT '',
+    Url String DEFAULT '',
+    ServiceName LowCardinality(String) DEFAULT '',
+    Attributes Map(String, String) DEFAULT map(),
+    INDEX idx_event_name EventName TYPE set(64) GRANULARITY 4,
+    INDEX idx_user_id UserId TYPE bloom_filter GRANULARITY 4
+)
+ENGINE = MergeTree
+PARTITION BY toDate(Timestamp)
+ORDER BY (OrgId, Timestamp, VisitorId, SessionId, Seq)
+TTL toDate(Timestamp) + INTERVAL 365 DAY;
+
-- @@ 625,0
+    VisitorId String DEFAULT '',
+    UserId String DEFAULT '',
+    GroupId String DEFAULT '',
-- @@ 819,18
-- @@ 1135,0
+CREATE MATERIALIZED VIEW IF NOT EXISTS identity_links_mv TO identity_links AS
+SELECT
+          OrgId,
+          VisitorId,
+          UserId,
+          StartTime AS FirstSeen
+        FROM session_replays
+        WHERE VisitorId != '' AND UserId != '';
+
-- @@ 1274,0
+CREATE MATERIALIZED VIEW IF NOT EXISTS product_events_mv TO product_events AS
+SELECT
+          OrgId,
+          Timestamp,
+          'browser' AS Source,
+          SessionId,
+          Seq,
+          VisitorId,
+          UserId,
+          GroupId,
+          Type AS Kind,
+          if(Type = 'navigation', '$pageview', Message) AS EventName,
+          domain(Url) AS Host,
+          path(Url) AS PagePath,
+          Url,
+          '' AS ServiceName,
+          Attributes
+        FROM session_events
+        WHERE Type IN ('navigation', 'custom');
+
-- @@ 1818,15
-- === v12 ===
-- @@ 2,2
+-- projectRevision: eb23d27abfa24eb9fb45ef730b20bf3846692926e2c0ca5a8e696f5cbe8ebd93
+-- localSchemaVersion: 12
-- @@ 381,1
+    SampleRateSum SimpleAggregateFunction(sum, Float64),
+    DurationQuantiles AggregateFunction(quantilesTDigestWeighted(0.5, 0.95), UInt64, UInt32)
-- @@ 418,1
+    DbNamespace LowCardinality(String),
+    DurationQuantiles AggregateFunction(quantilesTDigestWeighted(0.5, 0.95), UInt64, UInt32)
-- @@ 1354,1
+          sum(SampleRate) AS SampleRateSum,
+          quantilesTDigestWeightedState(0.5, 0.95)(Duration, toUInt32(greatest(SampleRate, 1.0))) AS DurationQuantiles
-- @@ 1401,1
+          sum(SampleRate) AS SampleRateSum,
+          quantilesTDigestWeightedState(0.5, 0.95)(Duration, toUInt32(greatest(SampleRate, 1.0))) AS DurationQuantiles
-- === v13 ===
-- @@ 2,2
+-- projectRevision: 27390bcb1160c0e9f9c1f91aba7c955e5b52a56dda7a7c0bfc6182ef07eaa945
+-- localSchemaVersion: 13
-- @@ 513,1
+    DurationQuantiles AggregateFunction(quantilesTDigest(0.5, 0.95), UInt64),
+    ClassifiedSpanCount SimpleAggregateFunction(sum, UInt64),
+    ServerSpanCount SimpleAggregateFunction(sum, UInt64),
+    RoutedSpanCount SimpleAggregateFunction(sum, UInt64)
-- @@ 531,1
+    DurationQuantiles AggregateFunction(quantilesTDigest(0.5, 0.95), UInt64),
+    ClassifiedSpanCount SimpleAggregateFunction(sum, UInt64),
+    ServerSpanCount SimpleAggregateFunction(sum, UInt64),
+    RoutedSpanCount SimpleAggregateFunction(sum, UInt64)
-- @@ 1500,1
+          quantilesTDigestMergeState(0.5, 0.95)(DurationQuantiles) AS DurationQuantiles,
+          sum(ClassifiedSpanCount) AS ClassifiedSpanCount,
+          sum(ServerSpanCount) AS ServerSpanCount,
+          sum(RoutedSpanCount) AS RoutedSpanCount
-- @@ 1516,1
+          quantilesTDigestState(0.5, 0.95)(Duration) AS DurationQuantiles,
+          count() AS ClassifiedSpanCount,
+          countIf(SpanKind IN ('Server', 'Consumer')) AS ServerSpanCount,
+          countIf(SpanAttributes['http.route'] != '') AS RoutedSpanCount
-- === v14 ===
-- @@ 2,2
+-- projectRevision: bb80c0c56201d0908a538c49cd2c4b528d42ddf79263dd3e7ec5fde06e1bfb85
+-- localSchemaVersion: 14
-- @@ 5,0
+CREATE TABLE IF NOT EXISTS ai_trace_index (
+    OrgId LowCardinality(String),
+    Timestamp DateTime64(9),
+    TraceId String,
+    SessionId String,
+    VendorId LowCardinality(String),
+    ServiceName LowCardinality(String)
+)
+ENGINE = MergeTree
+PARTITION BY toDate(Timestamp)
+ORDER BY (OrgId, Timestamp, TraceId)
+TTL toDate(Timestamp) + INTERVAL 30 DAY;
+
-- @@ 864,0
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS ai_trace_index_mv TO ai_trace_index AS
+SELECT
+          OrgId,
+          Timestamp,
+          TraceId,
+          SpanAttributes['maple_ai.session.id'] AS SessionId,
+          SpanAttributes['maple_ai.vendor.id'] AS VendorId,
+          ServiceName
+        FROM traces
+        WHERE SpanAttributes['maple_ai.vendor.id'] != '';
-- === v15 ===
-- @@ 2,2
+-- projectRevision: bf3419c18e581ffab5fa4e24aa56f421ac9c3d5a1ce734596747f2331d7d2ae0
+-- localSchemaVersion: 15
-- @@ 1563,1
+          ResourceAttributes['vcs.ref.head.revision'] AS CommitSha,
-- @@ 1584,1
+          ResourceAttributes['vcs.ref.head.revision'] AS CommitSha,
-- @@ 1607,1
+          ResourceAttributes['vcs.ref.head.revision'] AS CommitSha,
-- === v16 ===
-- @@ 2,1
+-- projectRevision: 25e53de2337d2079a4efc306435d995387cdf89cecafa60e142f5665ccdeebbb
-- @@ 11,1
+    ServiceName LowCardinality(String),
+    DeploymentEnv LowCardinality(String),
+    Model LowCardinality(String),
+    AgentName LowCardinality(String),
+    ToolName LowCardinality(String),
+    SpanId String,
+    ParentSpanId String,
+    Duration UInt64,
+    IsError UInt8,
+    IsLlmCall UInt8,
+    IsToolCall UInt8,
+    Tokens Float64,
+    Cost Float64
-- @@ 885,1
+          ServiceName,
+          coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv,
+          coalesce(nullIf(SpanAttributes['gen_ai.response.model'], ''), nullIf(SpanAttributes['gen_ai.request.model'], ''), nullIf(SpanAttributes['ai.response.model'], ''), nullIf(SpanAttributes['ai.model.id'], ''), SpanAttributes['llm.model_name']) AS Model,
+          coalesce(nullIf(SpanAttributes['gen_ai.agent.name'], ''), SpanAttributes['ai.telemetry.functionId']) AS AgentName,
+          coalesce(nullIf(SpanAttributes['gen_ai.tool.name'], ''), nullIf(SpanAttributes['ai.toolCall.name'], ''), SpanAttributes['tool.name']) AS ToolName,
+          SpanId,
+          ParentSpanId,
+          Duration,
+          toUInt8(((StatusCode = 'Error' OR SpanAttributes['error.type'] != '') OR SpanAttributes['gen_ai.response.status'] IN ('failed', 'error'))) AS IsError,
+          toUInt8((coalesce(nullIf(SpanAttributes['gen_ai.operation.name'], ''), multiIf(SpanAttributes['openinference.span.kind'] = 'LLM', 'chat', SpanAttributes['openinference.span.kind'] = 'TOOL', 'execute_tool', SpanAttributes['openinference.span.kind'] = 'AGENT', 'invoke_agent', SpanAttributes['openinference.span.kind'] = 'EMBEDDING', 'embeddings', SpanAttributes['openinference.span.kind'] = 'RETRIEVER', 'retrieval', '')) IN ('chat', 'generate_content', 'text_completion', 'fetch_response') OR (((coalesce(nullIf(SpanAttributes['gen_ai.operation.name'], ''), multiIf(SpanAttributes['openinference.span.kind'] = 'LLM', 'chat', SpanAttributes['openinference.span.kind'] = 'TOOL', 'execute_tool', SpanAttributes['openinference.span.kind'] = 'AGENT', 'invoke_agent', SpanAttributes['openinference.span.kind'] = 'EMBEDDING', 'embeddings', SpanAttributes['openinference.span.kind'] = 'RETRIEVER', 'retrieval', '')) NOT IN ('chat', 'generate_content', 'text_completion', 'fetch_response', 'embeddings', 'retrieval', 'execute_tool', 'invoke_agent', 'create_agent', 'invoke_workflow', 'plan', 'agent_step') AND NOT ((coalesce(nullIf(SpanAttributes['gen_ai.tool.name'], ''), nullIf(SpanAttributes['ai.toolCall.name'], ''), SpanAttributes['tool.name']) != '' OR lower(SpanName) LIKE '%tool%'))) AND NOT ((lower(SpanName) LIKE '%agent%' OR lower(SpanName) LIKE '%workflow%'))) AND (coalesce(nullIf(SpanAttributes['gen_ai.response.model'], ''), nullIf(SpanAttributes['gen_ai.request.model'], ''), nullIf(SpanAttributes['ai.response.model'], ''), nullIf(SpanAttributes['ai.model.id'], ''), SpanAttributes['llm.model_name']) != '' OR (lower(SpanName) LIKE '%chat%' OR lower(SpanName) LIKE '%completion%'))))) AS IsLlmCall,
+          toUInt8((coalesce(nullIf(SpanAttributes['gen_ai.operation.name'], ''), multiIf(SpanAttributes['openinference.span.kind'] = 'LLM', 'chat', SpanAttributes['openinference.span.kind'] = 'TOOL', 'execute_tool', SpanAttributes['openinference.span.kind'] = 'AGENT', 'invoke_agent', SpanAttributes['openinference.span.kind'] = 'EMBEDDING', 'embeddings', SpanAttributes['openinference.span.kind'] = 'RETRIEVER', 'retrieval', '')) IN ('execute_tool') OR (coalesce(nullIf(SpanAttributes['gen_ai.operation.name'], ''), multiIf(SpanAttributes['openinference.span.kind'] = 'LLM', 'chat', SpanAttributes['openinference.span.kind'] = 'TOOL', 'execute_tool', SpanAttributes['openinference.span.kind'] = 'AGENT', 'invoke_agent', SpanAttributes['openinference.span.kind'] = 'EMBEDDING', 'embeddings', SpanAttributes['openinference.span.kind'] = 'RETRIEVER', 'retrieval', '')) NOT IN ('chat', 'generate_content', 'text_completion', 'fetch_response', 'embeddings', 'retrieval', 'execute_tool', 'invoke_agent', 'create_agent', 'invoke_workflow', 'plan', 'agent_step') AND (coalesce(nullIf(SpanAttributes['gen_ai.tool.name'], ''), nullIf(SpanAttributes['ai.toolCall.name'], ''), SpanAttributes['tool.name']) != '' OR lower(SpanName) LIKE '%tool%')))) AS IsToolCall,
+          toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.prompt_tokens'], ''), nullIf(SpanAttributes['ai.usage.inputTokens'], ''), nullIf(SpanAttributes['ai.usage.promptTokens'], ''), SpanAttributes['llm.token_count.prompt'])) + toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.cache_read.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.input_tokens.cached'], ''), nullIf(SpanAttributes['ai.usage.cachedInputTokens'], ''), nullIf(SpanAttributes['ai.usage.inputTokenDetails.cacheReadTokens'], ''), SpanAttributes['llm.token_count.prompt_details.cache_read'])) + toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.cache_creation.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.cache_write.input_tokens'], ''), SpanAttributes['ai.usage.inputTokenDetails.cacheWriteTokens'])) + toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.output_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.completion_tokens'], ''), nullIf(SpanAttributes['ai.usage.outputTokens'], ''), nullIf(SpanAttributes['ai.usage.completionTokens'], ''), SpanAttributes['llm.token_count.completion'])) + toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.reasoning.output_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.output_tokens.reasoning'], ''), nullIf(SpanAttributes['ai.usage.reasoningTokens'], ''), nullIf(SpanAttributes['ai.usage.outputTokenDetails.reasoningTokens'], ''), SpanAttributes['llm.token_count.completion_details.reasoning'])) AS Tokens,
+          toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.cost'], ''), nullIf(SpanAttributes['gen_ai.usage.total_cost'], ''), SpanAttributes['llm.cost.total'])) AS Cost
-- === v17 ===
-- @@ 2,2
+-- projectRevision: 49d71eba3dac82c8ce787ae477e2c314114b2dc907b2382265c4bc15aa0b86ca
+-- localSchemaVersion: 16
-- @@ 81,0
+
+CREATE TABLE IF NOT EXISTS audit_log (
+    OrgId LowCardinality(String),
+    Id String,
+    OccurredAt DateTime64(3),
+    RecordedAt DateTime64(3),
+    ActorType LowCardinality(String),
+    UserId String,
+    ApiKeyId String,
+    ActorId String,
+    ActorLabel String,
+    AffectedUserId String,
+    Source LowCardinality(String),
+    Action LowCardinality(String),
+    Outcome LowCardinality(String),
+    DenialReason String,
+    ResourceType LowCardinality(String),
+    ResourceId String,
+    ChangedFields Array(String),
+    Changes String,
+    Metadata String,
+    RequestId String,
+    OriginIp String,
+    OriginCountry LowCardinality(String)
+)
+ENGINE = ReplacingMergeTree
+PARTITION BY toYYYYMM(OccurredAt)
+ORDER BY (OrgId, OccurredAt, Id)
+TTL toDate(OccurredAt) + INTERVAL 2190 DAY;
-- === v18 ===
-- @@ 2,2
+-- projectRevision: 354a3f51b4fc9cef85b49c7624d6c863e35c7786dbcf92552f593ca9493d8216
+-- localSchemaVersion: 18
-- @@ 402,0
+    TraceId String DEFAULT '',
+    SpanId String DEFAULT '',
-- @@ 403,1
+    INDEX idx_user_id UserId TYPE bloom_filter GRANULARITY 4,
+    INDEX idx_trace_id TraceId TYPE bloom_filter GRANULARITY 4
-- @@ 1404,1
+          Attributes,
+          '' AS TraceId,
+          '' AS SpanId
-- @@ 1407,0
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS product_events_traces_mv TO product_events AS
+SELECT
+          OrgId,
+  Timestamp,
+  'trace' AS Source,
+  SpanAttributes['session.id'] AS SessionId,
+  0 AS Seq,
+  SpanAttributes['maple.product_event.visitor_id'] AS VisitorId,
+  SpanAttributes['maple.product_event.user_id'] AS UserId,
+  SpanAttributes['maple.product_event.group_id'] AS GroupId,
+  'custom' AS Kind,
+  SpanAttributes['maple.product_event.name'] AS EventName,
+  domain(SpanAttributes['maple.product_event.url']) AS Host,
+  path(SpanAttributes['maple.product_event.url']) AS PagePath,
+  SpanAttributes['maple.product_event.url'] AS Url,
+  ServiceName,
+  mapUpdate(
+    CAST(
+      mapFilter(
+        (k, v) -> NOT startsWith(k, 'maple.product_event.')
+          AND (
+            NOT has(mapKeys(SpanAttributes), 'maple.product_event.include')
+            OR has(
+              arrayMap(
+                key -> trimBoth(key),
+                splitByChar(',', SpanAttributes['maple.product_event.include'])
+              ),
+              k
+            )
+          ),
+        SpanAttributes
+      ),
+      'Map(String, String)'
+    ),
+    mapApply(
+      (k, v) -> (substring(k, 26), v),
+      mapFilter((k, v) -> startsWith(k, 'maple.product_event.prop.'), SpanAttributes)
+    )
+  ) AS Attributes,
+  TraceId,
+  SpanId
+        FROM traces
+        WHERE SpanAttributes['maple.product_event.name'] != '';
-- === v19 ===
-- @@ 2,1
+-- projectRevision: 46001bd069c07ec8d4e47fd7aa9a5ed09b550f78ee28b93682a3d8242dc67766
-- @@ 23,1
+    Cost Float64,
+    ResponseId String
-- @@ 940,2
+          multiIf(SpanAttributes['maple_ai.vendor.id'] IN ('vercel_ai_sdk', 'maple'), greatest(toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.prompt_tokens'], ''), nullIf(SpanAttributes['ai.usage.inputTokens'], ''), nullIf(SpanAttributes['ai.usage.promptTokens'], ''), SpanAttributes['llm.token_count.prompt'])), toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.cache_read.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.input_tokens.cached'], ''), nullIf(SpanAttributes['ai.usage.cachedInputTokens'], ''), nullIf(SpanAttributes['ai.usage.inputTokenDetails.cacheReadTokens'], ''), SpanAttributes['llm.token_count.prompt_details.cache_read'])) + toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.cache_creation.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.cache_write.input_tokens'], ''), SpanAttributes['ai.usage.inputTokenDetails.cacheWriteTokens']))), coalesce(nullIf(SpanAttributes['gen_ai.provider.name'], ''), nullIf(SpanAttributes['gen_ai.system'], ''), nullIf(SpanAttributes['ai.model.provider'], ''), nullIf(SpanAttributes['llm.provider'], ''), SpanAttributes['llm.system']) IN ('openai', 'gcp.gemini', 'gemini', 'gcp.vertex_ai', 'vertex_ai', 'openrouter'), greatest(toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.prompt_tokens'], ''), nullIf(SpanAttributes['ai.usage.inputTokens'], ''), nullIf(SpanAttributes['ai.usage.promptTokens'], ''), SpanAttributes['llm.token_count.prompt'])), toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.cache_read.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.input_tokens.cached'], ''), nullIf(SpanAttributes['ai.usage.cachedInputTokens'], ''), nullIf(SpanAttributes['ai.usage.inputTokenDetails.cacheReadTokens'], ''), SpanAttributes['llm.token_count.prompt_details.cache_read'])) + toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.cache_creation.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.cache_write.input_tokens'], ''), SpanAttributes['ai.usage.inputTokenDetails.cacheWriteTokens']))), coalesce(nullIf(SpanAttributes['gen_ai.provider.name'], ''), nullIf(SpanAttributes['gen_ai.system'], ''), nullIf(SpanAttributes['ai.model.provider'], ''), nullIf(SpanAttributes['llm.provider'], ''), SpanAttributes['llm.system']) IN ('anthropic'), toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.prompt_tokens'], ''), nullIf(SpanAttributes['ai.usage.inputTokens'], ''), nullIf(SpanAttributes['ai.usage.promptTokens'], ''), SpanAttributes['llm.token_count.prompt'])) + toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.cache_read.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.input_tokens.cached'], ''), nullIf(SpanAttributes['ai.usage.cachedInputTokens'], ''), nullIf(SpanAttributes['ai.usage.inputTokenDetails.cacheReadTokens'], ''), SpanAttributes['llm.token_count.prompt_details.cache_read'])) + toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.cache_creation.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.cache_write.input_tokens'], ''), SpanAttributes['ai.usage.inputTokenDetails.cacheWriteTokens'])), greatest(toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.prompt_tokens'], ''), nullIf(SpanAttributes['ai.usage.inputTokens'], ''), nullIf(SpanAttributes['ai.usage.promptTokens'], ''), SpanAttributes['llm.token_count.prompt'])), toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.cache_read.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.input_tokens.cached'], ''), nullIf(SpanAttributes['ai.usage.cachedInputTokens'], ''), nullIf(SpanAttributes['ai.usage.inputTokenDetails.cacheReadTokens'], ''), SpanAttributes['llm.token_count.prompt_details.cache_read'])) + toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.cache_creation.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.cache_write.input_tokens'], ''), SpanAttributes['ai.usage.inputTokenDetails.cacheWriteTokens'])))) + multiIf(SpanAttributes['maple_ai.vendor.id'] IN ('vercel_ai_sdk', 'maple'), greatest(toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.output_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.completion_tokens'], ''), nullIf(SpanAttributes['ai.usage.outputTokens'], ''), nullIf(SpanAttributes['ai.usage.completionTokens'], ''), SpanAttributes['llm.token_count.completion'])), toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.reasoning.output_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.output_tokens.reasoning'], ''), nullIf(SpanAttributes['ai.usage.reasoningTokens'], ''), nullIf(SpanAttributes['ai.usage.outputTokenDetails.reasoningTokens'], ''), SpanAttributes['llm.token_count.completion_details.reasoning']))), coalesce(nullIf(SpanAttributes['gen_ai.provider.name'], ''), nullIf(SpanAttributes['gen_ai.system'], ''), nullIf(SpanAttributes['ai.model.provider'], ''), nullIf(SpanAttributes['llm.provider'], ''), SpanAttributes['llm.system']) IN ('anthropic', 'openai', 'openrouter'), greatest(toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.output_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.completion_tokens'], ''), nullIf(SpanAttributes['ai.usage.outputTokens'], ''), nullIf(SpanAttributes['ai.usage.completionTokens'], ''), SpanAttributes['llm.token_count.completion'])), toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.reasoning.output_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.output_tokens.reasoning'], ''), nullIf(SpanAttributes['ai.usage.reasoningTokens'], ''), nullIf(SpanAttributes['ai.usage.outputTokenDetails.reasoningTokens'], ''), SpanAttributes['llm.token_count.completion_details.reasoning']))), coalesce(nullIf(SpanAttributes['gen_ai.provider.name'], ''), nullIf(SpanAttributes['gen_ai.system'], ''), nullIf(SpanAttributes['ai.model.provider'], ''), nullIf(SpanAttributes['llm.provider'], ''), SpanAttributes['llm.system']) IN ('gcp.gemini', 'gemini', 'gcp.vertex_ai', 'vertex_ai'), toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.output_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.completion_tokens'], ''), nullIf(SpanAttributes['ai.usage.outputTokens'], ''), nullIf(SpanAttributes['ai.usage.completionTokens'], ''), SpanAttributes['llm.token_count.completion'])) + toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.reasoning.output_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.output_tokens.reasoning'], ''), nullIf(SpanAttributes['ai.usage.reasoningTokens'], ''), nullIf(SpanAttributes['ai.usage.outputTokenDetails.reasoningTokens'], ''), SpanAttributes['llm.token_count.completion_details.reasoning'])), greatest(toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.output_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.completion_tokens'], ''), nullIf(SpanAttributes['ai.usage.outputTokens'], ''), nullIf(SpanAttributes['ai.usage.completionTokens'], ''), SpanAttributes['llm.token_count.completion'])), toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.reasoning.output_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.output_tokens.reasoning'], ''), nullIf(SpanAttributes['ai.usage.reasoningTokens'], ''), nullIf(SpanAttributes['ai.usage.outputTokenDetails.reasoningTokens'], ''), SpanAttributes['llm.token_count.completion_details.reasoning'])))) AS Tokens,
+          toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.cost'], ''), nullIf(SpanAttributes['gen_ai.usage.total_cost'], ''), SpanAttributes['llm.cost.total'])) AS Cost,
+          coalesce(nullIf(SpanAttributes['gen_ai.response.id'], ''), SpanAttributes['ai.response.id']) AS ResponseId
-- === v20 ===
-- @@ 2,2
+-- projectRevision: f87dd560d4607f017adc21f444f7bb1d2f4a4c988c6edbe9b44dab806978c87c
+-- localSchemaVersion: 20
-- @@ 950,3
+          -- Only fill the old Unknown Error bucket. Event values (including
+          -- empty fields) and spans with StatusMessage keep every hash input.
+          _ei = 0 AND StatusMessage = '' AS _useAttrs,
+          if(
+            _ei > 0, EventsAttributes[_ei]['exception.type'],
+            if(_useAttrs, coalesce(nullIf(SpanAttributes['exception.type'], ''), SpanAttributes['error.type']), '')
+          ) AS _exType,
+          if(
+            _ei > 0, EventsAttributes[_ei]['exception.message'],
+            if(_useAttrs, coalesce(nullIf(SpanAttributes['exception.message'], ''), SpanAttributes['error.message']), StatusMessage)
+          ) AS _exMsg,
+          if(
+            _ei > 0, EventsAttributes[_ei]['exception.stacktrace'],
+            if(_useAttrs, SpanAttributes['exception.stacktrace'], '')
+          ) AS _exStack,
+          if(_useAttrs, _exMsg, StatusMessage) AS _msgText,
-- @@ 985,2
+          isValidJSON(_msgText) AS _isJson,
+          _isJson AND JSONType(_msgText) = 'Object' AS _isJsonObj,
-- @@ 996,1
+                JSONExtractKeysAndValuesRaw(_msgText)
-- @@ 1014,1
+              replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(substringUTF8(_msgText, 1, 400), '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '\'[^\' ]*/[^\' ]*\'|\'[^\' ]{25,}\'', '\'#\''), '"[^" ]*/[^" ]*"|"[^" ]{25,}"', '"#"'), '`[^` ]*/[^` ]*`|`[^` ]{25,}`', '`#`'), '[0-9a-fA-F-]{6,}|[0-9]+', '#'),
-- @@ 1022,7
+            JSONExtractString(_msgText, 'title')   != '', JSONExtractString(_msgText, 'title'),
+            JSONExtractString(_msgText, 'message') != '', JSONExtractString(_msgText, 'message'),
+            JSONExtractString(_msgText, 'error')   != '', JSONExtractString(_msgText, 'error'),
+            JSONExtractString(_msgText, '_tag')    != '', JSONExtractString(_msgText, '_tag'),
+            JSONExtractString(_msgText, 'reason')  != '', JSONExtractString(_msgText, 'reason'),
+            JSONExtractString(_msgText, 'name')    != '', JSONExtractString(_msgText, 'name'),
+            JSONExtractString(_msgText, 'type')    != '', extract(JSONExtractString(_msgText, 'type'), '([^/]+)$'),
-- @@ 1032,2
+            _msgText = '', 'Unknown Error',
+            position(_msgText, '{ readonly') = 1 OR position(_msgText, '└─') > 0,
-- @@ 1035,2
+                extract(_msgText, 'readonly (\\w+)') != '',
+                concat('Schema parse error: ', extract(_msgText, 'readonly (\\w+)')),
-- @@ 1039,6
+            _isJsonObj OR position(_msgText, '[') = 1, _jsonLabel,
+            left(_msgText, multiIf(
+              position(_msgText, ': ')  > 3, toInt64(position(_msgText, ': '))  - 1,
+              position(_msgText, ' (')  > 3, toInt64(position(_msgText, ' (')) - 1,
+              position(_msgText, '\n') > 3, toInt64(position(_msgText, '\n')) - 1,
+              least(toInt64(length(_msgText)), 150)
-- @@ 1078,3
+          -- span only when all hold: 4xx, no exception event, no exception.type
+          -- attribute, and no error.type beyond the status code itself (HTTP
+          -- semconv sets error.type to the bare status on a non-2xx response,
+          -- which carries no exception). 5xx and anything carrying a real
+          -- exception still count, and SpanKind is deliberately not consulted —
+          -- these are Client spans.
-- @@ 1084,1
+            AND SpanAttributes['exception.type'] = ''
+            AND (SpanAttributes['error.type'] = '' OR SpanAttributes['error.type'] = toString(_httpStatus))
-- @@ 1090,3
+          -- Only fill the old Unknown Error bucket. Event values (including
+          -- empty fields) and spans with StatusMessage keep every hash input.
+          _ei = 0 AND StatusMessage = '' AS _useAttrs,
+          if(
+            _ei > 0, EventsAttributes[_ei]['exception.type'],
+            if(_useAttrs, coalesce(nullIf(SpanAttributes['exception.type'], ''), SpanAttributes['error.type']), '')
+          ) AS _exType,
+          if(
+            _ei > 0, EventsAttributes[_ei]['exception.message'],
+            if(_useAttrs, coalesce(nullIf(SpanAttributes['exception.message'], ''), SpanAttributes['error.message']), StatusMessage)
+          ) AS _exMsg,
+          if(
+            _ei > 0, EventsAttributes[_ei]['exception.stacktrace'],
+            if(_useAttrs, SpanAttributes['exception.stacktrace'], '')
+          ) AS _exStack,
+          if(_useAttrs, _exMsg, StatusMessage) AS _msgText,
-- @@ 1125,2
+          isValidJSON(_msgText) AS _isJson,
+          _isJson AND JSONType(_msgText) = 'Object' AS _isJsonObj,
-- @@ 1136,1
+                JSONExtractKeysAndValuesRaw(_msgText)
-- @@ 1154,1
+              replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(substringUTF8(_msgText, 1, 400), '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '\'[^\' ]*/[^\' ]*\'|\'[^\' ]{25,}\'', '\'#\''), '"[^" ]*/[^" ]*"|"[^" ]{25,}"', '"#"'), '`[^` ]*/[^` ]*`|`[^` ]{25,}`', '`#`'), '[0-9a-fA-F-]{6,}|[0-9]+', '#'),
-- @@ 1162,7
+            JSONExtractString(_msgText, 'title')   != '', JSONExtractString(_msgText, 'title'),
+            JSONExtractString(_msgText, 'message') != '', JSONExtractString(_msgText, 'message'),
+            JSONExtractString(_msgText, 'error')   != '', JSONExtractString(_msgText, 'error'),
+            JSONExtractString(_msgText, '_tag')    != '', JSONExtractString(_msgText, '_tag'),
+            JSONExtractString(_msgText, 'reason')  != '', JSONExtractString(_msgText, 'reason'),
+            JSONExtractString(_msgText, 'name')    != '', JSONExtractString(_msgText, 'name'),
+            JSONExtractString(_msgText, 'type')    != '', extract(JSONExtractString(_msgText, 'type'), '([^/]+)$'),
-- @@ 1172,2
+            _msgText = '', 'Unknown Error',
+            position(_msgText, '{ readonly') = 1 OR position(_msgText, '└─') > 0,
-- @@ 1175,2
+                extract(_msgText, 'readonly (\\w+)') != '',
+                concat('Schema parse error: ', extract(_msgText, 'readonly (\\w+)')),
-- @@ 1179,6
+            _isJsonObj OR position(_msgText, '[') = 1, _jsonLabel,
+            left(_msgText, multiIf(
+              position(_msgText, ': ')  > 3, toInt64(position(_msgText, ': '))  - 1,
+              position(_msgText, ' (')  > 3, toInt64(position(_msgText, ' (')) - 1,
+              position(_msgText, '\n') > 3, toInt64(position(_msgText, '\n')) - 1,
+              least(toInt64(length(_msgText)), 150)
-- @@ 1218,3
+          -- span only when all hold: 4xx, no exception event, no exception.type
+          -- attribute, and no error.type beyond the status code itself (HTTP
+          -- semconv sets error.type to the bare status on a non-2xx response,
+          -- which carries no exception). 5xx and anything carrying a real
+          -- exception still count, and SpanKind is deliberately not consulted —
+          -- these are Client spans.
-- @@ 1224,1
+            AND SpanAttributes['exception.type'] = ''
+            AND (SpanAttributes['error.type'] = '' OR SpanAttributes['error.type'] = toString(_httpStatus))
-- === v21 ===
-- @@ 2,2
+-- projectRevision: ea148c77d6e7dc0328cdbdd85bbdac2f6a5c7860b20c26771fbba349dccaca01
+-- localSchemaVersion: 21
-- @@ 24,1
+    ResponseId String,
+    VendorVersion LowCardinality(String),
+    InputTokens Float64,
+    CacheReadTokens Float64,
+    CacheWriteTokens Float64,
+    OutputTokens Float64,
+    ReasoningTokens Float64
-- @@ 943,1
+          coalesce(nullIf(SpanAttributes['gen_ai.response.id'], ''), SpanAttributes['ai.response.id']) AS ResponseId,
+          SpanAttributes['maple_ai.vendor.version'] AS VendorVersion,
+          multiIf(SpanAttributes['maple_ai.vendor.id'] IN ('vercel_ai_sdk', 'maple'), greatest(0, toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.prompt_tokens'], ''), nullIf(SpanAttributes['ai.usage.inputTokens'], ''), nullIf(SpanAttributes['ai.usage.promptTokens'], ''), SpanAttributes['llm.token_count.prompt'])) - toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.cache_read.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.input_tokens.cached'], ''), nullIf(SpanAttributes['ai.usage.cachedInputTokens'], ''), nullIf(SpanAttributes['ai.usage.inputTokenDetails.cacheReadTokens'], ''), SpanAttributes['llm.token_count.prompt_details.cache_read'])) - toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.cache_creation.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.cache_write.input_tokens'], ''), SpanAttributes['ai.usage.inputTokenDetails.cacheWriteTokens']))), coalesce(nullIf(SpanAttributes['gen_ai.provider.name'], ''), nullIf(SpanAttributes['gen_ai.system'], ''), nullIf(SpanAttributes['ai.model.provider'], ''), nullIf(SpanAttributes['llm.provider'], ''), SpanAttributes['llm.system']) IN ('openai', 'gcp.gemini', 'gemini', 'gcp.vertex_ai', 'vertex_ai', 'openrouter'), greatest(0, toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.prompt_tokens'], ''), nullIf(SpanAttributes['ai.usage.inputTokens'], ''), nullIf(SpanAttributes['ai.usage.promptTokens'], ''), SpanAttributes['llm.token_count.prompt'])) - toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.cache_read.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.input_tokens.cached'], ''), nullIf(SpanAttributes['ai.usage.cachedInputTokens'], ''), nullIf(SpanAttributes['ai.usage.inputTokenDetails.cacheReadTokens'], ''), SpanAttributes['llm.token_count.prompt_details.cache_read'])) - toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.cache_creation.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.cache_write.input_tokens'], ''), SpanAttributes['ai.usage.inputTokenDetails.cacheWriteTokens']))), coalesce(nullIf(SpanAttributes['gen_ai.provider.name'], ''), nullIf(SpanAttributes['gen_ai.system'], ''), nullIf(SpanAttributes['ai.model.provider'], ''), nullIf(SpanAttributes['llm.provider'], ''), SpanAttributes['llm.system']) IN ('anthropic'), toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.prompt_tokens'], ''), nullIf(SpanAttributes['ai.usage.inputTokens'], ''), nullIf(SpanAttributes['ai.usage.promptTokens'], ''), SpanAttributes['llm.token_count.prompt'])), greatest(0, toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.prompt_tokens'], ''), nullIf(SpanAttributes['ai.usage.inputTokens'], ''), nullIf(SpanAttributes['ai.usage.promptTokens'], ''), SpanAttributes['llm.token_count.prompt'])) - toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.cache_read.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.input_tokens.cached'], ''), nullIf(SpanAttributes['ai.usage.cachedInputTokens'], ''), nullIf(SpanAttributes['ai.usage.inputTokenDetails.cacheReadTokens'], ''), SpanAttributes['llm.token_count.prompt_details.cache_read'])) - toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.cache_creation.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.cache_write.input_tokens'], ''), SpanAttributes['ai.usage.inputTokenDetails.cacheWriteTokens'])))) AS InputTokens,
+          toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.cache_read.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.input_tokens.cached'], ''), nullIf(SpanAttributes['ai.usage.cachedInputTokens'], ''), nullIf(SpanAttributes['ai.usage.inputTokenDetails.cacheReadTokens'], ''), SpanAttributes['llm.token_count.prompt_details.cache_read'])) AS CacheReadTokens,
+          toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.cache_creation.input_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.cache_write.input_tokens'], ''), SpanAttributes['ai.usage.inputTokenDetails.cacheWriteTokens'])) AS CacheWriteTokens,
+          multiIf(SpanAttributes['maple_ai.vendor.id'] IN ('vercel_ai_sdk', 'maple'), greatest(0, toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.output_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.completion_tokens'], ''), nullIf(SpanAttributes['ai.usage.outputTokens'], ''), nullIf(SpanAttributes['ai.usage.completionTokens'], ''), SpanAttributes['llm.token_count.completion'])) - toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.reasoning.output_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.output_tokens.reasoning'], ''), nullIf(SpanAttributes['ai.usage.reasoningTokens'], ''), nullIf(SpanAttributes['ai.usage.outputTokenDetails.reasoningTokens'], ''), SpanAttributes['llm.token_count.completion_details.reasoning']))), coalesce(nullIf(SpanAttributes['gen_ai.provider.name'], ''), nullIf(SpanAttributes['gen_ai.system'], ''), nullIf(SpanAttributes['ai.model.provider'], ''), nullIf(SpanAttributes['llm.provider'], ''), SpanAttributes['llm.system']) IN ('anthropic', 'openai', 'openrouter'), greatest(0, toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.output_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.completion_tokens'], ''), nullIf(SpanAttributes['ai.usage.outputTokens'], ''), nullIf(SpanAttributes['ai.usage.completionTokens'], ''), SpanAttributes['llm.token_count.completion'])) - toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.reasoning.output_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.output_tokens.reasoning'], ''), nullIf(SpanAttributes['ai.usage.reasoningTokens'], ''), nullIf(SpanAttributes['ai.usage.outputTokenDetails.reasoningTokens'], ''), SpanAttributes['llm.token_count.completion_details.reasoning']))), coalesce(nullIf(SpanAttributes['gen_ai.provider.name'], ''), nullIf(SpanAttributes['gen_ai.system'], ''), nullIf(SpanAttributes['ai.model.provider'], ''), nullIf(SpanAttributes['llm.provider'], ''), SpanAttributes['llm.system']) IN ('gcp.gemini', 'gemini', 'gcp.vertex_ai', 'vertex_ai'), toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.output_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.completion_tokens'], ''), nullIf(SpanAttributes['ai.usage.outputTokens'], ''), nullIf(SpanAttributes['ai.usage.completionTokens'], ''), SpanAttributes['llm.token_count.completion'])), greatest(0, toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.output_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.completion_tokens'], ''), nullIf(SpanAttributes['ai.usage.outputTokens'], ''), nullIf(SpanAttributes['ai.usage.completionTokens'], ''), SpanAttributes['llm.token_count.completion'])) - toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.reasoning.output_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.output_tokens.reasoning'], ''), nullIf(SpanAttributes['ai.usage.reasoningTokens'], ''), nullIf(SpanAttributes['ai.usage.outputTokenDetails.reasoningTokens'], ''), SpanAttributes['llm.token_count.completion_details.reasoning'])))) AS OutputTokens,
+          toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.reasoning.output_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.output_tokens.reasoning'], ''), nullIf(SpanAttributes['ai.usage.reasoningTokens'], ''), nullIf(SpanAttributes['ai.usage.outputTokenDetails.reasoningTokens'], ''), SpanAttributes['llm.token_count.completion_details.reasoning'])) AS ReasoningTokens
-- === v22 ===
-- @@ 2,2
+-- projectRevision: 6e808770701e2aab114095362a87342f11e60773379d06b955a688bb017e3cee
+-- localSchemaVersion: 22
-- @@ 30,1
+    ReasoningTokens Float64,
+    ErrorType LowCardinality(String),
+    StatusMessage String,
+    ToolDescription String,
+    FailedToolCallResult String,
+    ErrorFingerprint UInt64
-- @@ 955,1
+          toFloat64OrZero(coalesce(nullIf(SpanAttributes['gen_ai.usage.reasoning.output_tokens'], ''), nullIf(SpanAttributes['gen_ai.usage.output_tokens.reasoning'], ''), nullIf(SpanAttributes['ai.usage.reasoningTokens'], ''), nullIf(SpanAttributes['ai.usage.outputTokenDetails.reasoningTokens'], ''), SpanAttributes['llm.token_count.completion_details.reasoning'])) AS ReasoningTokens,
+          SpanAttributes['error.type'] AS ErrorType,
+          leftUTF8(StatusMessage, 400) AS StatusMessage,
+          leftUTF8(coalesce(nullIf(SpanAttributes['gen_ai.tool.description'], ''), SpanAttributes['tool.description']), 2000) AS ToolDescription,
+          if((((StatusCode = 'Error' OR SpanAttributes['error.type'] != '') OR SpanAttributes['gen_ai.response.status'] IN ('failed', 'error')) AND (coalesce(nullIf(SpanAttributes['gen_ai.operation.name'], ''), multiIf(SpanAttributes['openinference.span.kind'] = 'LLM', 'chat', SpanAttributes['openinference.span.kind'] = 'TOOL', 'execute_tool', SpanAttributes['openinference.span.kind'] = 'AGENT', 'invoke_agent', SpanAttributes['openinference.span.kind'] = 'EMBEDDING', 'embeddings', SpanAttributes['openinference.span.kind'] = 'RETRIEVER', 'retrieval', '')) IN ('execute_tool') OR (coalesce(nullIf(SpanAttributes['gen_ai.operation.name'], ''), multiIf(SpanAttributes['openinference.span.kind'] = 'LLM', 'chat', SpanAttributes['openinference.span.kind'] = 'TOOL', 'execute_tool', SpanAttributes['openinference.span.kind'] = 'AGENT', 'invoke_agent', SpanAttributes['openinference.span.kind'] = 'EMBEDDING', 'embeddings', SpanAttributes['openinference.span.kind'] = 'RETRIEVER', 'retrieval', '')) NOT IN ('chat', 'generate_content', 'text_completion', 'fetch_response', 'embeddings', 'retrieval', 'execute_tool', 'invoke_agent', 'create_agent', 'invoke_workflow', 'plan', 'agent_step') AND (coalesce(nullIf(SpanAttributes['gen_ai.tool.name'], ''), nullIf(SpanAttributes['ai.toolCall.name'], ''), SpanAttributes['tool.name']) != '' OR lower(SpanName) LIKE '%tool%')))), leftUTF8(coalesce(nullIf(SpanAttributes['gen_ai.tool.call.result'], ''), SpanAttributes['ai.toolCall.result']), 1000), '') AS FailedToolCallResult,
+          if(((StatusCode = 'Error' OR SpanAttributes['error.type'] != '') OR SpanAttributes['gen_ai.response.status'] IN ('failed', 'error')), cityHash64(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(leftUTF8(coalesce(nullIf(if((((StatusCode = 'Error' OR SpanAttributes['error.type'] != '') OR SpanAttributes['gen_ai.response.status'] IN ('failed', 'error')) AND (coalesce(nullIf(SpanAttributes['gen_ai.operation.name'], ''), multiIf(SpanAttributes['openinference.span.kind'] = 'LLM', 'chat', SpanAttributes['openinference.span.kind'] = 'TOOL', 'execute_tool', SpanAttributes['openinference.span.kind'] = 'AGENT', 'invoke_agent', SpanAttributes['openinference.span.kind'] = 'EMBEDDING', 'embeddings', SpanAttributes['openinference.span.kind'] = 'RETRIEVER', 'retrieval', '')) IN ('execute_tool') OR (coalesce(nullIf(SpanAttributes['gen_ai.operation.name'], ''), multiIf(SpanAttributes['openinference.span.kind'] = 'LLM', 'chat', SpanAttributes['openinference.span.kind'] = 'TOOL', 'execute_tool', SpanAttributes['openinference.span.kind'] = 'AGENT', 'invoke_agent', SpanAttributes['openinference.span.kind'] = 'EMBEDDING', 'embeddings', SpanAttributes['openinference.span.kind'] = 'RETRIEVER', 'retrieval', '')) NOT IN ('chat', 'generate_content', 'text_completion', 'fetch_response', 'embeddings', 'retrieval', 'execute_tool', 'invoke_agent', 'create_agent', 'invoke_workflow', 'plan', 'agent_step') AND (coalesce(nullIf(SpanAttributes['gen_ai.tool.name'], ''), nullIf(SpanAttributes['ai.toolCall.name'], ''), SpanAttributes['tool.name']) != '' OR lower(SpanName) LIKE '%tool%')))), leftUTF8(coalesce(nullIf(SpanAttributes['gen_ai.tool.call.result'], ''), SpanAttributes['ai.toolCall.result']), 1000), ''), ''), leftUTF8(StatusMessage, 400)), 400), '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '\'[^\' ]*/[^\' ]*\'|\'[^\' ]{25,}\'', '\'#\''), '"[^" ]*/[^" ]*"|"[^" ]{25,}"', '"#"'), '`[^` ]*/[^` ]*`|`[^` ]{25,}`', '`#`'), '[0-9a-fA-F-]{6,}|[0-9]+', '#')), 0) AS ErrorFingerprint
-- === v23 ===
-- @@ 2,2
+-- projectRevision: 455ff9a387c6e0b10a3083278c020d73ea622f1e30a106fb833bcb2262a94d6f
+-- localSchemaVersion: 23
-- @@ 5,0
+CREATE TABLE IF NOT EXISTS ai_crawler_requests (
+    OrgId LowCardinality(String),
+    Timestamp DateTime64(9),
+    TraceId String,
+    ServiceName LowCardinality(String),
+    Crawler LowCardinality(String),
+    Host LowCardinality(String),
+    Path String,
+    HttpStatus UInt16
+)
+ENGINE = MergeTree
+PARTITION BY toDate(Timestamp)
+ORDER BY (OrgId, Timestamp, TraceId)
+TTL toDate(Timestamp) + INTERVAL 30 DAY;
+
-- @@ 933,0
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS ai_crawler_requests_mv TO ai_crawler_requests AS
+SELECT
+          OrgId,
+          Timestamp,
+          TraceId,
+          ServiceName,
+          arrayElement(['GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'anthropic-ai', 'Claude-SearchBot', 'Claude-User', 'PerplexityBot', 'Perplexity-User', 'Meta-ExternalAgent', 'Meta-WebIndexer', 'Meta-ExternalFetcher', 'Bytespider', 'MistralAI-User', 'CCBot', 'Amazonbot', 'DuckAssistBot', 'cohere-training-data-crawler', 'cohere-ai'], multiSearchFirstIndexCaseInsensitive(coalesce(nullIf(SpanAttributes['user_agent.original'], ''), nullIf(SpanAttributes['http.user_agent'], ''), ''), ['GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'anthropic-ai', 'Claude-SearchBot', 'Claude-User', 'PerplexityBot', 'Perplexity-User', 'meta-externalagent', 'meta-webindexer', 'meta-externalfetcher', 'Bytespider', 'MistralAI-User', 'CCBot', 'Amazonbot', 'DuckAssistBot', 'cohere-training-data-crawler', 'cohere-ai'])) AS Crawler,
+          lower(replaceRegexpOne(coalesce(nullIf(SpanAttributes['server.address'], ''), nullIf(SpanAttributes['http.host'], ''), nullIf(SpanAttributes['net.host.name'], ''), nullIf(domain(SpanAttributes['url.full']), ''), nullIf(domain(SpanAttributes['http.url']), ''), ''), ':[0-9]+$', '')) AS Host,
+          leftUTF8(coalesce(nullIf(SpanAttributes['url.path'], ''), nullIf(replaceRegexpOne(SpanAttributes['http.target'], '[?#].*$', ''), ''), nullIf(path(SpanAttributes['url.full']), ''), nullIf(path(SpanAttributes['http.url']), ''), ''), 512) AS Path,
+          toUInt16OrZero(coalesce(nullIf(SpanAttributes['http.response.status_code'], ''), nullIf(SpanAttributes['http.status_code'], ''), '')) AS HttpStatus
+        FROM traces
+        WHERE SpanKind = 'Server'
+          AND multiSearchFirstIndexCaseInsensitive(coalesce(nullIf(SpanAttributes['user_agent.original'], ''), nullIf(SpanAttributes['http.user_agent'], ''), ''), ['GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'anthropic-ai', 'Claude-SearchBot', 'Claude-User', 'PerplexityBot', 'Perplexity-User', 'meta-externalagent', 'meta-webindexer', 'meta-externalfetcher', 'Bytespider', 'MistralAI-User', 'CCBot', 'Amazonbot', 'DuckAssistBot', 'cohere-training-data-crawler', 'cohere-ai']) > 0
+          AND leftUTF8(coalesce(nullIf(SpanAttributes['url.path'], ''), nullIf(replaceRegexpOne(SpanAttributes['http.target'], '[?#].*$', ''), ''), nullIf(path(SpanAttributes['url.full']), ''), nullIf(path(SpanAttributes['http.url']), ''), ''), 512) != '';
-- === v24 ===
-- @@ 2,1
+-- projectRevision: eee23295aa263ed5dce623418acbe3cdffac84bbea15570e3ac20b4e1d3b9b50
-- @@ 860,0
+CREATE TABLE IF NOT EXISTS trace_facets_hourly (
+    OrgId LowCardinality(String),
+    Hour DateTime,
+    ServiceName LowCardinality(String),
+    SpanName String,
+    HttpMethod LowCardinality(String),
+    HttpStatusCode LowCardinality(String),
+    DeploymentEnv LowCardinality(String),
+    ServiceNamespace LowCardinality(String),
+    HasError UInt8,
+    TraceCount SimpleAggregateFunction(sum, UInt64),
+    DurationMin SimpleAggregateFunction(min, UInt64),
+    DurationMax SimpleAggregateFunction(max, UInt64),
+    DurationQuantiles AggregateFunction(quantilesTDigest(0.5, 0.95), UInt64)
+)
+ENGINE = AggregatingMergeTree
+PARTITION BY toYYYYMM(Hour)
+ORDER BY (OrgId, Hour, ServiceName, SpanName, HttpMethod, HttpStatusCode, DeploymentEnv, ServiceNamespace, HasError)
+TTL Hour + INTERVAL 30 DAY;
+
-- @@ 1983,0
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS trace_facets_hourly_mv TO trace_facets_hourly AS
+SELECT
+          OrgId,
+          toStartOfHour(Timestamp) AS Hour,
+          ServiceName,
+          SpanName,
+          HttpMethod,
+          HttpStatusCode,
+          DeploymentEnv,
+          ServiceNamespace,
+          HasError,
+          count() AS TraceCount,
+          min(Duration) AS DurationMin,
+          max(Duration) AS DurationMax,
+          quantilesTDigestState(0.5, 0.95)(Duration) AS DurationQuantiles
+        FROM trace_list_mv
+        GROUP BY OrgId, Hour, ServiceName, SpanName, HttpMethod, HttpStatusCode, DeploymentEnv, ServiceNamespace, HasError;
-- === v25 ===
-- @@ 2,2
+-- projectRevision: 92181b09631cc85a9bfc1ea57dc85000f3c6770b0799e5b357692f4634ce8042
+-- localSchemaVersion: 24
-- @@ 876,1
+PARTITION BY toDate(Hour)
-- === v26 ===
-- @@ 2,2
+-- projectRevision: 6f17e5994398bfddfebe6a99f13f097bbe822a95820cf6e0cb575082823d4f32
+-- localSchemaVersion: 26
-- @@ 993,3
+          SpanAttributes['maple_ai.model'] AS Model,
+          SpanAttributes['maple_ai.agent.name'] AS AgentName,
+          SpanAttributes['maple_ai.tool.name'] AS ToolName,
-- @@ 999,6
+          toUInt8(SpanAttributes['maple_ai.error'] = '1') AS IsError,
+          toUInt8(SpanAttributes['maple_ai.llm_call'] = '1') AS IsLlmCall,
+          toUInt8(SpanAttributes['maple_ai.tool_call'] = '1') AS IsToolCall,
+          toFloat64OrZero(SpanAttributes['maple_ai.usage.input_tokens']) + toFloat64OrZero(SpanAttributes['maple_ai.usage.cache_read_tokens']) + toFloat64OrZero(SpanAttributes['maple_ai.usage.cache_write_tokens']) + toFloat64OrZero(SpanAttributes['maple_ai.usage.output_tokens']) + toFloat64OrZero(SpanAttributes['maple_ai.usage.reasoning_tokens']) AS Tokens,
+          toFloat64OrZero(SpanAttributes['maple_ai.usage.cost']) AS Cost,
+          SpanAttributes['maple_ai.response.id'] AS ResponseId,
-- @@ 1006,5
+          toFloat64OrZero(SpanAttributes['maple_ai.usage.input_tokens']) AS InputTokens,
+          toFloat64OrZero(SpanAttributes['maple_ai.usage.cache_read_tokens']) AS CacheReadTokens,
+          toFloat64OrZero(SpanAttributes['maple_ai.usage.cache_write_tokens']) AS CacheWriteTokens,
+          toFloat64OrZero(SpanAttributes['maple_ai.usage.output_tokens']) AS OutputTokens,
+          toFloat64OrZero(SpanAttributes['maple_ai.usage.reasoning_tokens']) AS ReasoningTokens,
-- @@ 1013,3
+          SpanAttributes['maple_ai.tool.description'] AS ToolDescription,
+          SpanAttributes['maple_ai.tool.error_result'] AS FailedToolCallResult,
+          if(SpanAttributes['maple_ai.error'] = '1', cityHash64(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(leftUTF8(coalesce(nullIf(SpanAttributes['maple_ai.tool.error_result'], ''), leftUTF8(StatusMessage, 400)), 400), '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '\'[^\' ]*/[^\' ]*\'|\'[^\' ]{25,}\'', '\'#\''), '"[^" ]*/[^" ]*"|"[^" ]{25,}"', '"#"'), '`[^` ]*/[^` ]*`|`[^` ]{25,}`', '`#`'), '[0-9a-fA-F-]{6,}|[0-9]+', '#')), 0) AS ErrorFingerprint
-- === v27 ===
-- @@ 2,2
+-- projectRevision: 4305027b76678ea156f64ad487cad6557295c8e138c7fc4fb0e076d81c5e5247
+-- localSchemaVersion: 27
-- @@ 77,1
+    ErrorCategory LowCardinality(String),
+    SkipReason LowCardinality(String) DEFAULT ''
-- === v28 ===
-- @@ 2,2
+-- projectRevision: 6c40bbce25f0440e6c3d83eb54307565485620b46787fc993b312a1e1ed75f8a
+-- localSchemaVersion: 28
-- @@ 684,0
+    SpanKind LowCardinality(String) DEFAULT '',
+    IsRoot UInt8 DEFAULT 0,
-- @@ 1820,1
+          ResourceAttributes['service.namespace'] AS ServiceNamespace,
+          SpanKind,
+          toUInt8(ParentSpanId = '') AS IsRoot
-- === v29 ===
-- @@ 2,2
+-- projectRevision: 6946cd8703d07c0be3ef010ccbde01194cbfd3ac8e324dd6f36da99132a6fbba
+-- localSchemaVersion: 29
-- @@ 1603,1
+          AND coalesce(nullIf(SpanAttributes['db.system.name'], ''), SpanAttributes['db.system']) = ''
-- === v30 ===
-- @@ 2,2
+-- projectRevision: a9e17246b1cf0b92e8af1cb6a16606c9de70698233d82bb295231da6e22da702
+-- localSchemaVersion: 30
-- @@ 1041,31
-- @@ 1083,1
+                kv -> concat(kv.1, '=', replaceRegexpAll(kv.2, '[0-9a-fA-F-]{6,}|[0-9]+', '#')),
-- @@ 1097,1
+          -- then ids and every digit run. See ERROR_MSG_REDACTIONS for the order,
-- @@ 1102,1
+              replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(substringUTF8(_msgText, 1, 400), '\\x1b\\[[0-9;]*m', ''), '^((\\[Error\\]|[\\s\\S]*?DB::Exception:)[\\s\\S]*?)( [Ii]n scope | [Ww]hile processing )[\\s\\S]*', '\\1'), '(^|[ \\t\\r\\n\'"(`=])~/[^ \'"`:,)]*', '\\1PATH'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '\\b[a-z]{2,8}_[a-z]*[A-Z0-9][A-Za-z0-9]{8,}\\b', 'ID'), '\\b[0-9A-HJKMNP-TV-Z]{26}\\b', 'ID'), '\\b(HTTP|[Ss]tatus|returned|code|failed|failed with)(:? ?)([1-4][0-9][0-9]|500)\\b', '\\1\\2§\\3'), '\\b(HTTP|[Ss]tatus|returned|code|failed|failed with)(:? ?)5(0[1-9]|[1-9][0-9])\\b', '\\1\\2§5xx'), '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '\'[^\' ]*/[^\' ]*\'|\'[^\' ]{25,}\'', '\'#\''), '"[^" ]*/[^" ]*"|"[^" ]{25,}"', '"#"'), '`[^` ]*/[^` ]*`|`[^` ]{25,}`', '`#`'), '(§[1-4][0-9][0-9]|§500|§5xx)|[0-9a-fA-F-]{6,}|[0-9]+', '\\1#'), '§([1-4][0-9][0-9]|500|5xx)#', '\\1'),
-- @@ 1106,0
+          -- Frame lines are matched by SHAPE, not by "contains :NUMBER". The old
+          -- rule accepted any line with a colon-digit, which let non-frame lines
+          -- in: Drizzle's `params: <row values>` line, and the `Type: message`
+          -- header (`Code: 62`, `position 1628`, embedded timestamps). Row values
+          -- and message text then entered the hash and split one bug into
+          -- thousands of issues — 23,035 fingerprints for six real
+          -- AnomalyPersistenceError call sites, 15,051 for thirteen DatabaseError
+          -- ones.
+          --
+          -- The pattern is rendered from FRAME_LINE_PATTERN in fingerprint.ts,
+          -- as is every redaction below. They used to be hand-copied here, which
+          -- let the reference implementation the tests exercise drift away from
+          -- the SQL that actually runs, silently.
+          arraySlice(
+            arrayFilter(
+              line -> match(line, '^[ \\t]*at |^[ \\t]*File "|^[ \\t]+from [^ ]+:[0-9]+|^[^ \\t@]+@[^ \\t]*:[0-9]+|^[ \\t]+[^ \\t]+\\.(go|rs):[0-9]+|^[0-9]+ +\\S.* +0x[0-9a-fA-F]+')
+                AND position(line, '(definition)') = 0
+                AND NOT match(line, '^[ \\t]*at \\['),
+              splitByChar('\n', _exStack)
+            ),
+            -- A namespaced type plus its message names one failure: keep only the
+            -- throw site. With no message the frames are all that is left; keep 3.
+            1, if(position(_exType, '/') > 0 AND _msgSig != '', 1, 3)
+          ) AS _rawFrames,
+          -- Redact every volatile token a frame line can carry: the URL origin
+          -- (so preview hosts share one fingerprint), Vite's 8-char bundle
+          -- content hash (so a deploy does not re-split every triaged browser and
+          -- Worker issue), then line numbers, hex pointers and long id runs. See
+          -- FRAME_REDACTIONS for the order and the reasoning.
+          arrayMap(
+            line -> replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(line, '@[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*', '@#'), '\\(index [0-9]+\\)', '(index #)'), 'file:///bundle/', ''), 'https?://[^/ )]+', ''), '(-[A-Za-z0-9_-]{8})+\\.js', '.js'), '(-[A-Za-z0-9_-]{8})+\\.css', '.css'), '(/_astro/[^/ ).]+)\\.[A-Za-z0-9_-]{8}\\.js', '\\1.js'), ':[0-9]+|line [0-9]+|0x[0-9a-fA-F]+|[0-9a-fA-F]{8,}|[0-9]{6,}', ''),
+            _rawFrames
+          ) AS _topFrames,
+          if(length(_topFrames) > 0, _topFrames[1], '') AS _topFrame,
+          arrayStringConcat(_topFrames, '\n') AS _fpFrames,
-- @@ 1156,1
+          cityHash64(OrgId, ServiceName, _exType, _fpFrames, _msgSig, 'fp3') AS FingerprintHash,
-- @@ 1198,31
-- @@ 1240,1
+                kv -> concat(kv.1, '=', replaceRegexpAll(kv.2, '[0-9a-fA-F-]{6,}|[0-9]+', '#')),
-- @@ 1254,1
+          -- then ids and every digit run. See ERROR_MSG_REDACTIONS for the order,
-- @@ 1259,1
+              replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(substringUTF8(_msgText, 1, 400), '\\x1b\\[[0-9;]*m', ''), '^((\\[Error\\]|[\\s\\S]*?DB::Exception:)[\\s\\S]*?)( [Ii]n scope | [Ww]hile processing )[\\s\\S]*', '\\1'), '(^|[ \\t\\r\\n\'"(`=])~/[^ \'"`:,)]*', '\\1PATH'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '\\b[a-z]{2,8}_[a-z]*[A-Z0-9][A-Za-z0-9]{8,}\\b', 'ID'), '\\b[0-9A-HJKMNP-TV-Z]{26}\\b', 'ID'), '\\b(HTTP|[Ss]tatus|returned|code|failed|failed with)(:? ?)([1-4][0-9][0-9]|500)\\b', '\\1\\2§\\3'), '\\b(HTTP|[Ss]tatus|returned|code|failed|failed with)(:? ?)5(0[1-9]|[1-9][0-9])\\b', '\\1\\2§5xx'), '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '\'[^\' ]*/[^\' ]*\'|\'[^\' ]{25,}\'', '\'#\''), '"[^" ]*/[^" ]*"|"[^" ]{25,}"', '"#"'), '`[^` ]*/[^` ]*`|`[^` ]{25,}`', '`#`'), '(§[1-4][0-9][0-9]|§500|§5xx)|[0-9a-fA-F-]{6,}|[0-9]+', '\\1#'), '§([1-4][0-9][0-9]|500|5xx)#', '\\1'),
-- @@ 1263,0
+          -- Frame lines are matched by SHAPE, not by "contains :NUMBER". The old
+          -- rule accepted any line with a colon-digit, which let non-frame lines
+          -- in: Drizzle's `params: <row values>` line, and the `Type: message`
+          -- header (`Code: 62`, `position 1628`, embedded timestamps). Row values
+          -- and message text then entered the hash and split one bug into
+          -- thousands of issues — 23,035 fingerprints for six real
+          -- AnomalyPersistenceError call sites, 15,051 for thirteen DatabaseError
+          -- ones.
+          --
+          -- The pattern is rendered from FRAME_LINE_PATTERN in fingerprint.ts,
+          -- as is every redaction below. They used to be hand-copied here, which
+          -- let the reference implementation the tests exercise drift away from
+          -- the SQL that actually runs, silently.
+          arraySlice(
+            arrayFilter(
+              line -> match(line, '^[ \\t]*at |^[ \\t]*File "|^[ \\t]+from [^ ]+:[0-9]+|^[^ \\t@]+@[^ \\t]*:[0-9]+|^[ \\t]+[^ \\t]+\\.(go|rs):[0-9]+|^[0-9]+ +\\S.* +0x[0-9a-fA-F]+')
+                AND position(line, '(definition)') = 0
+                AND NOT match(line, '^[ \\t]*at \\['),
+              splitByChar('\n', _exStack)
+            ),
+            -- A namespaced type plus its message names one failure: keep only the
+            -- throw site. With no message the frames are all that is left; keep 3.
+            1, if(position(_exType, '/') > 0 AND _msgSig != '', 1, 3)
+          ) AS _rawFrames,
+          -- Redact every volatile token a frame line can carry: the URL origin
+          -- (so preview hosts share one fingerprint), Vite's 8-char bundle
+          -- content hash (so a deploy does not re-split every triaged browser and
+          -- Worker issue), then line numbers, hex pointers and long id runs. See
+          -- FRAME_REDACTIONS for the order and the reasoning.
+          arrayMap(
+            line -> replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(line, '@[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*', '@#'), '\\(index [0-9]+\\)', '(index #)'), 'file:///bundle/', ''), 'https?://[^/ )]+', ''), '(-[A-Za-z0-9_-]{8})+\\.js', '.js'), '(-[A-Za-z0-9_-]{8})+\\.css', '.css'), '(/_astro/[^/ ).]+)\\.[A-Za-z0-9_-]{8}\\.js', '\\1.js'), ':[0-9]+|line [0-9]+|0x[0-9a-fA-F]+|[0-9a-fA-F]{8,}|[0-9]{6,}', ''),
+            _rawFrames
+          ) AS _topFrames,
+          if(length(_topFrames) > 0, _topFrames[1], '') AS _topFrame,
+          arrayStringConcat(_topFrames, '\n') AS _fpFrames,
-- @@ 1313,1
+          cityHash64(OrgId, ServiceName, _exType, _fpFrames, _msgSig, 'fp3') AS FingerprintHash,
-- === v31 ===
-- @@ 2,2
+-- projectRevision: 64b7ae1279269efadefe2cb5773eaf28967c16da7af3d0659c297770532bbc97
+-- localSchemaVersion: 31
-- @@ 1092,1
+                AND NOT match(line, '^[ \\t]*at \\[')
+                AND NOT match(line, '^[ \\t]*at ([^(:]|:[^0-9])*:?$'),
-- @@ 1253,1
+                AND NOT match(line, '^[ \\t]*at \\[')
+                AND NOT match(line, '^[ \\t]*at ([^(:]|:[^0-9])*:?$'),
-- === v32 ===
-- @@ 2,1
+-- projectRevision: 9c4759bea56d9544000d0326a35b6224fa56ec76c373ce34bf16869430700c0a
-- @@ 78,1
+    SkipReason LowCardinality(String) DEFAULT '',
+    Level LowCardinality(String) DEFAULT ''
-- === v33 ===
-- @@ 2,2
+-- projectRevision: db777d28f4f94811f0b293d34a408f57064352c5c2d9eb0f254096aadcf2ef20
+-- localSchemaVersion: 33
-- @@ 884,0
+CREATE TABLE IF NOT EXISTS trace_index (
+    OrgId LowCardinality(String),
+    TraceId String,
+    ServiceName LowCardinality(String),
+    Bucket DateTime,
+    MinTimestamp SimpleAggregateFunction(min, DateTime64(9)),
+    MaxTimestamp SimpleAggregateFunction(max, DateTime64(9))
+)
+ENGINE = AggregatingMergeTree
+PARTITION BY toDate(Bucket)
+ORDER BY (OrgId, TraceId, ServiceName, Bucket)
+TTL toDate(Bucket) + INTERVAL 30 DAY;
+
-- @@ 2037,0
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS trace_index_mv TO trace_index AS
+SELECT
+          OrgId,
+          TraceId,
+          ServiceName,
+          toStartOfFiveMinutes(Timestamp) AS Bucket,
+          min(Timestamp) AS MinTimestamp,
+          max(Timestamp) AS MaxTimestamp
+        FROM traces
+        GROUP BY OrgId, TraceId, ServiceName, Bucket;
-- === v34 ===
-- @@ 2,2
+-- projectRevision: 1556508a7d0ab1742b24db8137a5d6095180466e04ecc6ac52a9078b5080218a
+-- localSchemaVersion: 34
-- @@ 953,0
+    INDEX idx_span_name SpanName TYPE bloom_filter(0.01) GRANULARITY 1,
-- @@ 962,1
+ORDER BY (OrgId, ServiceName, toStartOfFiveMinutes(Timestamp), TraceId)
-- === v35 ===
-- @@ 2,2
+-- projectRevision: 8ee31c200e0cbc87734f192de98b1e1b5ec380bcfa43d2bfbde8f15f5b78954d
+-- localSchemaVersion: 35
-- @@ 844,20
-- @@ 2016,17
-- === v36 ===
-- @@ 2,2
+-- projectRevision: 2cc5757c35a332dd84455e14103a33295893e68fdca89de9bf4ccdbbf33dbf8c
+-- localSchemaVersion: 36
-- @@ 96,1
+TTL toDate(Hour) + INTERVAL 90 DAY;
-- @@ 109,1
+TTL toDate(Hour) + INTERVAL 90 DAY;
-- @@ 161,1
+TTL toDate(Timestamp) + INTERVAL 90 DAY;
-- @@ 184,1
+TTL toDate(Timestamp) + INTERVAL 90 DAY;
-- @@ 203,1
+TTL toDate(Minute) + INTERVAL 90 DAY;
-- @@ 283,1
+TTL toDate(Hour) + INTERVAL 90 DAY;
-- @@ 490,1
+TTL toDate(Timestamp) + INTERVAL 30 DAY;
-- @@ 586,1
+TTL toDate(Timestamp) + INTERVAL 30 DAY;
-- @@ 692,1
+TTL toDate(Timestamp) + INTERVAL 30 DAY;
-- @@ 862,1
+TTL toDate(Hour) + INTERVAL 30 DAY;
-- @@ 898,1
+TTL toDate(Timestamp) + INTERVAL 30 DAY;
-- === v37 ===
-- @@ 2,2
+-- projectRevision: 9e33c2639e0c1546e43e6cd52280a9a501927cc2f6ba778f10198dad08a52da3
+-- localSchemaVersion: 37
-- @@ 828,0
+CREATE TABLE IF NOT EXISTS source_usage_hourly (
+    OrgId LowCardinality(String),
+    SourceId String,
+    Hour DateTime,
+    SpanCount UInt64,
+    SpanSizeBytes UInt64,
+    LogCount UInt64,
+    LogSizeBytes UInt64,
+    MetricCount UInt64,
+    MetricSizeBytes UInt64
+)
+ENGINE = SummingMergeTree
+ORDER BY (OrgId, SourceId, Hour)
+TTL Hour + INTERVAL 90 DAY;
+
-- @@ 1974,0
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS source_usage_logs_mv TO source_usage_hourly AS
+SELECT
+          OrgId,
+          ResourceAttributes['maple_source_id'] AS SourceId,
+          toStartOfHour(TimestampTime) AS Hour,
+          0 AS SpanCount,
+          0 AS SpanSizeBytes,
+          count() AS LogCount,
+          sum(length(Body) + 200) AS LogSizeBytes,
+          0 AS MetricCount,
+          0 AS MetricSizeBytes
+        FROM logs
+        WHERE ResourceAttributes['maple_source_id'] != ''
+        GROUP BY OrgId, SourceId, Hour;
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS source_usage_metrics_exp_histogram_mv TO source_usage_hourly AS
+SELECT
+          OrgId,
+          ResourceAttributes['maple_source_id'] AS SourceId,
+          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
+          0 AS SpanCount,
+          0 AS SpanSizeBytes,
+          0 AS LogCount,
+          0 AS LogSizeBytes,
+          count() AS MetricCount,
+          count() * 300 AS MetricSizeBytes
+        FROM metrics_exponential_histogram
+        WHERE ResourceAttributes['maple_source_id'] != ''
+        GROUP BY OrgId, SourceId, Hour;
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS source_usage_metrics_gauge_mv TO source_usage_hourly AS
+SELECT
+          OrgId,
+          ResourceAttributes['maple_source_id'] AS SourceId,
+          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
+          0 AS SpanCount,
+          0 AS SpanSizeBytes,
+          0 AS LogCount,
+          0 AS LogSizeBytes,
+          count() AS MetricCount,
+          count() * 150 AS MetricSizeBytes
+        FROM metrics_gauge
+        WHERE ResourceAttributes['maple_source_id'] != ''
+        GROUP BY OrgId, SourceId, Hour;
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS source_usage_metrics_histogram_mv TO source_usage_hourly AS
+SELECT
+          OrgId,
+          ResourceAttributes['maple_source_id'] AS SourceId,
+          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
+          0 AS SpanCount,
+          0 AS SpanSizeBytes,
+          0 AS LogCount,
+          0 AS LogSizeBytes,
+          count() AS MetricCount,
+          count() * 250 AS MetricSizeBytes
+        FROM metrics_histogram
+        WHERE ResourceAttributes['maple_source_id'] != ''
+        GROUP BY OrgId, SourceId, Hour;
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS source_usage_metrics_sum_mv TO source_usage_hourly AS
+SELECT
+          OrgId,
+          ResourceAttributes['maple_source_id'] AS SourceId,
+          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
+          0 AS SpanCount,
+          0 AS SpanSizeBytes,
+          0 AS LogCount,
+          0 AS LogSizeBytes,
+          count() AS MetricCount,
+          count() * 150 AS MetricSizeBytes
+        FROM metrics_sum
+        WHERE ResourceAttributes['maple_source_id'] != ''
+        GROUP BY OrgId, SourceId, Hour;
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS source_usage_traces_mv TO source_usage_hourly AS
+SELECT
+          OrgId,
+          ResourceAttributes['maple_source_id'] AS SourceId,
+          toStartOfHour(toDateTime(Timestamp)) AS Hour,
+          count() AS SpanCount,
+          sum(length(SpanName) + 300) AS SpanSizeBytes,
+          0 AS LogCount,
+          0 AS LogSizeBytes,
+          0 AS MetricCount,
+          0 AS MetricSizeBytes
+        FROM traces
+        WHERE ResourceAttributes['maple_source_id'] != ''
+        GROUP BY OrgId, SourceId, Hour;
-- === v38 ===
-- @@ 2,1
+-- projectRevision: 254be0396778febcafa4a5b5f6dfff07c0af73b2078c528fcf2bfa98cfa7a884
-- @@ 140,0
+CREATE TABLE IF NOT EXISTS ci_jobs (
+    OrgId LowCardinality(String),
+    Timestamp DateTime64(9),
+    TraceId String,
+    SpanId String,
+    Owner LowCardinality(String),
+    Repository LowCardinality(String),
+    Pipeline LowCardinality(String),
+    RunId String,
+    Attempt UInt16,
+    Job LowCardinality(String),
+    Result LowCardinality(String),
+    StatusCode LowCardinality(String),
+    Duration UInt64,
+    QueueMs UInt32,
+    Url String,
+    FailureReason String,
+    RunnerName LowCardinality(String),
+    RunnerLabels LowCardinality(String)
+)
+ENGINE = MergeTree
+PARTITION BY toYYYYMM(Timestamp)
+ORDER BY (OrgId, Timestamp, TraceId)
+TTL toDate(Timestamp) + INTERVAL 365 DAY;
+
+CREATE TABLE IF NOT EXISTS ci_runs (
+    OrgId LowCardinality(String),
+    Timestamp DateTime64(9),
+    TraceId String,
+    SpanId String,
+    Owner LowCardinality(String),
+    Repository LowCardinality(String),
+    Pipeline LowCardinality(String),
+    RunId String,
+    RunNumber UInt64,
+    Attempt UInt16,
+    Result LowCardinality(String),
+    Duration UInt64,
+    Url String,
+    Branch String,
+    Revision String,
+    TriggerEvent LowCardinality(String),
+    Actor LowCardinality(String),
+    PullRequest UInt32,
+    WorkflowPath LowCardinality(String)
+)
+ENGINE = MergeTree
+PARTITION BY toYYYYMM(Timestamp)
+ORDER BY (OrgId, Timestamp, TraceId)
+TTL toDate(Timestamp) + INTERVAL 365 DAY;
+
-- @@ 1031,0
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS ci_jobs_mv TO ci_jobs AS
+SELECT
+          OrgId,
+          Timestamp,
+          TraceId,
+          SpanId,
+          ResourceAttributes['vcs.owner.name'] AS Owner,
+          ResourceAttributes['vcs.repository.name'] AS Repository,
+          SpanAttributes['cicd.pipeline.name'] AS Pipeline,
+          SpanAttributes['cicd.pipeline.run.id'] AS RunId,
+          toUInt16OrZero(SpanAttributes['maple.cicd.run_attempt']) AS Attempt,
+          SpanAttributes['cicd.pipeline.task.name'] AS Job,
+          SpanAttributes['cicd.pipeline.task.run.result'] AS Result,
+          StatusCode,
+          Duration,
+          toUInt32OrZero(SpanAttributes['maple.cicd.queue_duration_ms']) AS QueueMs,
+          SpanAttributes['cicd.pipeline.task.run.url.full'] AS Url,
+          SpanAttributes['maple.cicd.failure.reason'] AS FailureReason,
+          SpanAttributes['cicd.worker.name'] AS RunnerName,
+          SpanAttributes['maple.cicd.runner_labels'] AS RunnerLabels
+        FROM traces
+        WHERE ServiceName = 'github-actions'
+          AND ParentSpanId != ''
+          AND SpanAttributes['cicd.pipeline.task.name'] != ''
+          AND SpanAttributes['maple.cicd.step.number'] = '';
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS ci_runs_mv TO ci_runs AS
+SELECT
+          OrgId,
+          Timestamp,
+          TraceId,
+          SpanId,
+          ResourceAttributes['vcs.owner.name'] AS Owner,
+          ResourceAttributes['vcs.repository.name'] AS Repository,
+          SpanAttributes['cicd.pipeline.name'] AS Pipeline,
+          SpanAttributes['cicd.pipeline.run.id'] AS RunId,
+          toUInt64OrZero(SpanAttributes['maple.cicd.run_number']) AS RunNumber,
+          toUInt16OrZero(SpanAttributes['maple.cicd.run_attempt']) AS Attempt,
+          SpanAttributes['cicd.pipeline.result'] AS Result,
+          Duration,
+          SpanAttributes['cicd.pipeline.run.url.full'] AS Url,
+          SpanAttributes['vcs.ref.head.name'] AS Branch,
+          SpanAttributes['vcs.ref.head.revision'] AS Revision,
+          SpanAttributes['maple.cicd.trigger_event'] AS TriggerEvent,
+          SpanAttributes['maple.cicd.actor'] AS Actor,
+          toUInt32OrZero(SpanAttributes['vcs.change.id']) AS PullRequest,
+          SpanAttributes['maple.cicd.workflow_path'] AS WorkflowPath
+        FROM traces
+        WHERE ServiceName = 'github-actions'
+          AND ParentSpanId = '';
-- === v39 ===
-- @@ 2,2
+-- projectRevision: e7b95d1b604397872fb83af2729e88d85240c69d33a422f219d6a13bda3cfe14
+-- localSchemaVersion: 39
-- @@ 506,0
+CREATE TABLE IF NOT EXISTS service_endpoint_details_hourly (
+    OrgId LowCardinality(String),
+    ServiceName LowCardinality(String),
+    Hour DateTime,
+    DeploymentEnv LowCardinality(String),
+    SpanName String,
+    HttpStatusCode LowCardinality(String),
+    ErrorType LowCardinality(String),
+    SpanCount SimpleAggregateFunction(sum, UInt64),
+    EstimatedSpanCount SimpleAggregateFunction(sum, Float64),
+    DurationQuantiles AggregateFunction(quantilesTDigest(0.5, 0.95, 0.99), UInt64),
+    BodySizeQuantiles AggregateFunction(quantilesTDigestIf(0.5, 0.95, 0.99), UInt64, UInt8),
+    BodySizeMax SimpleAggregateFunction(max, UInt64),
+    BodyCount SimpleAggregateFunction(sum, UInt64),
+    UserAgents AggregateFunction(approx_top_k(10), String),
+    SlowestDuration SimpleAggregateFunction(max, UInt64),
+    SlowestTraceId AggregateFunction(argMax, String, UInt64),
+    SlowestTimestamp AggregateFunction(argMax, DateTime64(9), UInt64),
+    SlowestBodySize AggregateFunction(argMax, Int64, UInt64)
+)
+ENGINE = AggregatingMergeTree
+PARTITION BY toYYYYMM(Hour)
+ORDER BY (OrgId, ServiceName, Hour, DeploymentEnv, SpanName, HttpStatusCode, ErrorType)
+TTL toDate(Hour) + INTERVAL 90 DAY;
+
-- @@ 653,1
+    RoutedSpanCount SimpleAggregateFunction(sum, UInt64),
+    HttpClassifiedSpanCount SimpleAggregateFunction(sum, UInt64),
+    HttpStatusCount SimpleAggregateFunction(sum, UInt64),
+    Http4xxCount SimpleAggregateFunction(sum, UInt64),
+    Http5xxCount SimpleAggregateFunction(sum, UInt64),
+    RequestBodyBytes SimpleAggregateFunction(sum, UInt64),
+    RequestBodyCount SimpleAggregateFunction(sum, UInt64)
-- @@ 674,1
+    RoutedSpanCount SimpleAggregateFunction(sum, UInt64),
+    HttpClassifiedSpanCount SimpleAggregateFunction(sum, UInt64),
+    HttpStatusCount SimpleAggregateFunction(sum, UInt64),
+    Http4xxCount SimpleAggregateFunction(sum, UInt64),
+    Http5xxCount SimpleAggregateFunction(sum, UInt64),
+    RequestBodyBytes SimpleAggregateFunction(sum, UInt64),
+    RequestBodyCount SimpleAggregateFunction(sum, UInt64)
-- @@ 1690,0
+CREATE MATERIALIZED VIEW IF NOT EXISTS service_endpoint_details_hourly_mv TO service_endpoint_details_hourly AS
+SELECT
+          OrgId,
+          ServiceName,
+          toStartOfHour(toDateTime(Timestamp)) AS Hour,
+          coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv,
+          if(((SpanName LIKE 'http.server %' OR SpanName IN ('GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS')) AND (SpanAttributes['http.route'] != '' OR SpanAttributes['url.path'] != '')), concat(if(SpanName LIKE 'http.server %', replaceOne(SpanName, 'http.server ', ''), SpanName), ' ', if(SpanAttributes['http.route'] != '', SpanAttributes['http.route'], SpanAttributes['url.path'])), SpanName) AS SpanName,
+          if(SpanAttributes['http.status_code'] != '', SpanAttributes['http.status_code'], SpanAttributes['http.response.status_code']) AS HttpStatusCode,
+          SpanAttributes['error.type'] AS ErrorType,
+          count() AS SpanCount,
+          sum(SampleRate) AS EstimatedSpanCount,
+          quantilesTDigestState(0.5, 0.95, 0.99)(Duration) AS DurationQuantiles,
+          quantilesTDigestIfState(0.5, 0.95, 0.99)(ifNull(toUInt64OrNull(if(SpanAttributes['http.request.body.size'] != '', SpanAttributes['http.request.body.size'], SpanAttributes['http.request_content_length'])), 0), toUInt64OrNull(if(SpanAttributes['http.request.body.size'] != '', SpanAttributes['http.request.body.size'], SpanAttributes['http.request_content_length'])) IS NOT NULL) AS BodySizeQuantiles,
+          maxIf(ifNull(toUInt64OrNull(if(SpanAttributes['http.request.body.size'] != '', SpanAttributes['http.request.body.size'], SpanAttributes['http.request_content_length'])), 0), toUInt64OrNull(if(SpanAttributes['http.request.body.size'] != '', SpanAttributes['http.request.body.size'], SpanAttributes['http.request_content_length'])) IS NOT NULL) AS BodySizeMax,
+          countIf(toUInt64OrNull(if(SpanAttributes['http.request.body.size'] != '', SpanAttributes['http.request.body.size'], SpanAttributes['http.request_content_length'])) IS NOT NULL) AS BodyCount,
+          approx_top_kState(10)(coalesce(nullIf(SpanAttributes['user_agent.original'], ''), nullIf(SpanAttributes['http.user_agent'], ''), '')) AS UserAgents,
+          max(Duration) AS SlowestDuration,
+          argMaxState(TraceId, Duration) AS SlowestTraceId,
+          argMaxState(Timestamp, Duration) AS SlowestTimestamp,
+          argMaxState(ifNull(toInt64(toUInt64OrNull(if(SpanAttributes['http.request.body.size'] != '', SpanAttributes['http.request.body.size'], SpanAttributes['http.request_content_length']))), -1), Duration) AS SlowestBodySize
+        FROM traces
+        WHERE SpanKind = 'Server'
+          AND if(SpanAttributes['http.status_code'] != '', SpanAttributes['http.status_code'], SpanAttributes['http.response.status_code']) != ''
+        GROUP BY OrgId, ServiceName, Hour, DeploymentEnv, SpanName, HttpStatusCode, ErrorType;
+
-- @@ 1868,1
+          sum(RoutedSpanCount) AS RoutedSpanCount,
+          sum(HttpClassifiedSpanCount) AS HttpClassifiedSpanCount,
+          sum(HttpStatusCount) AS HttpStatusCount,
+          sum(Http4xxCount) AS Http4xxCount,
+          sum(Http5xxCount) AS Http5xxCount,
+          sum(RequestBodyBytes) AS RequestBodyBytes,
+          sum(RequestBodyCount) AS RequestBodyCount
-- @@ 1887,1
+          countIf(SpanAttributes['http.route'] != '') AS RoutedSpanCount,
+          count() AS HttpClassifiedSpanCount,
+          countIf(SpanKind = 'Server' AND if(SpanAttributes['http.status_code'] != '', SpanAttributes['http.status_code'], SpanAttributes['http.response.status_code']) != '') AS HttpStatusCount,
+          countIf(SpanKind = 'Server' AND toUInt16OrZero(if(SpanAttributes['http.status_code'] != '', SpanAttributes['http.status_code'], SpanAttributes['http.response.status_code'])) BETWEEN 400 AND 499) AS Http4xxCount,
+          countIf(SpanKind = 'Server' AND toUInt16OrZero(if(SpanAttributes['http.status_code'] != '', SpanAttributes['http.status_code'], SpanAttributes['http.response.status_code'])) BETWEEN 500 AND 599) AS Http5xxCount,
+          sumIf(ifNull(toUInt64OrNull(if(SpanAttributes['http.request.body.size'] != '', SpanAttributes['http.request.body.size'], SpanAttributes['http.request_content_length'])), 0), SpanKind = 'Server' AND toUInt64OrNull(if(SpanAttributes['http.request.body.size'] != '', SpanAttributes['http.request.body.size'], SpanAttributes['http.request_content_length'])) IS NOT NULL) AS RequestBodyBytes,
+          countIf(SpanKind = 'Server' AND toUInt64OrNull(if(SpanAttributes['http.request.body.size'] != '', SpanAttributes['http.request.body.size'], SpanAttributes['http.request_content_length'])) IS NOT NULL) AS RequestBodyCount
-- === v40 ===
-- @@ 2,2
+-- projectRevision: befd51cfa39b2318879056a04820aea4a21d06e59849abc9b4ce4c13cd2d1429
+-- localSchemaVersion: 40
-- @@ 565,1
+ORDER BY (OrgId, toStartOfFiveMinutes(Timestamp), TraceId, ParentSpanId)
-- @@ 661,1
+ORDER BY (OrgId, toStartOfFiveMinutes(Timestamp), TraceId, SpanId)
-- === v41 ===
-- @@ 2,1
+-- projectRevision: 84d71c441453145d4a6686a969219cbce30bfa030199ae5ace9d26f45c157d79
-- @@ 589,0
+CREATE TABLE IF NOT EXISTS service_map_db_edges_minutely (
+    OrgId LowCardinality(String),
+    Minute DateTime,
+    ServiceName LowCardinality(String),
+    DbSystem LowCardinality(String),
+    DbNamespace LowCardinality(String),
+    DeploymentEnv LowCardinality(String),
+    CallCount SimpleAggregateFunction(sum, UInt64),
+    ErrorCount SimpleAggregateFunction(sum, UInt64),
+    DurationSumMs SimpleAggregateFunction(sum, Float64),
+    MaxDurationMs SimpleAggregateFunction(max, Float64),
+    SampleRateSum SimpleAggregateFunction(sum, Float64),
+    DurationQuantiles AggregateFunction(quantilesTDigestWeighted(0.5, 0.95), UInt64, UInt32),
+    FirstInsertedAt SimpleAggregateFunction(min, DateTime)
+)
+ENGINE = AggregatingMergeTree
+PARTITION BY toDate(Minute)
+ORDER BY (OrgId, Minute, DeploymentEnv, ServiceName, DbSystem, DbNamespace)
+TTL toDate(Minute) + INTERVAL 30 DAY;
+
-- @@ 1838,0
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS service_map_db_edges_minutely_mv TO service_map_db_edges_minutely AS
+SELECT
+          OrgId,
+          toStartOfMinute(toDateTime(Timestamp)) AS Minute,
+          ServiceName,
+          coalesce(nullIf(SpanAttributes['db.system.name'], ''), SpanAttributes['db.system']) AS DbSystem,
+          if(match(coalesce(nullIf(SpanAttributes['db.namespace'], ''), nullIf(SpanAttributes['db.name'], ''), nullIf(SpanAttributes['server.address'], ''), SpanAttributes['net.peer.name']), '^([0-9a-fA-F]{32}|.*[.]hyperdrive[.]local)$'), 'hyperdrive', coalesce(nullIf(SpanAttributes['db.namespace'], ''), nullIf(SpanAttributes['db.name'], ''), nullIf(SpanAttributes['server.address'], ''), SpanAttributes['net.peer.name'])) AS DbNamespace,
+          coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv,
+          count() AS CallCount,
+          countIf(StatusCode = 'Error') AS ErrorCount,
+          sum(Duration / 1000000) AS DurationSumMs,
+          max(Duration / 1000000) AS MaxDurationMs,
+          sum(SampleRate) AS SampleRateSum,
+          quantilesTDigestWeightedState(0.5, 0.95)(Duration, toUInt32(greatest(SampleRate, 1.0))) AS DurationQuantiles,
+          now() AS FirstInsertedAt
+        FROM traces
+        WHERE SpanKind IN ('Client', 'Producer')
+          AND coalesce(nullIf(SpanAttributes['db.system.name'], ''), SpanAttributes['db.system']) != ''
+          AND ServiceName != ''
+        GROUP BY OrgId, Minute, ServiceName, DbSystem, DbNamespace, DeploymentEnv;
-- === v42 ===
-- @@ 2,2
+-- projectRevision: d9939909374ae775821f46c1f58f078e35391c3a297d3926516e316e6e8a2ab2
+-- localSchemaVersion: 42
-- @@ 493,0
+CREATE TABLE IF NOT EXISTS scanner_requests (
+    OrgId LowCardinality(String),
+    Timestamp DateTime64(9),
+    TraceId String,
+    ServiceName LowCardinality(String),
+    Signature LowCardinality(String),
+    Scanner LowCardinality(String),
+    Host LowCardinality(String),
+    Path String,
+    HttpStatus UInt16,
+    ClientAddress String,
+    UserAgent String
+)
+ENGINE = MergeTree
+PARTITION BY toDate(Timestamp)
+ORDER BY (OrgId, Timestamp, TraceId)
+TTL toDate(Timestamp) + INTERVAL 30 DAY;
+
-- @@ 825,0
+CREATE TABLE IF NOT EXISTS service_runtimes_hourly (
+    OrgId LowCardinality(String),
+    Hour DateTime,
+    ServiceName LowCardinality(String),
+    DeploymentEnv LowCardinality(String),
+    RuntimeName LowCardinality(String),
+    RuntimeVersion LowCardinality(String),
+    ExecutableName LowCardinality(String),
+    SdkLanguage LowCardinality(String),
+    SdkName LowCardinality(String),
+    SdkVersion LowCardinality(String),
+    SpanCount UInt64
+)
+ENGINE = SummingMergeTree
+PARTITION BY toDate(Hour)
+ORDER BY (OrgId, Hour, ServiceName, DeploymentEnv, RuntimeName, RuntimeVersion, ExecutableName, SdkLanguage, SdkName, SdkVersion)
+TTL toDate(Hour) + INTERVAL 90 DAY;
+
-- @@ 1747,0
+CREATE MATERIALIZED VIEW IF NOT EXISTS scanner_requests_mv TO scanner_requests AS
+SELECT
+          OrgId,
+          Timestamp,
+          TraceId,
+          ServiceName,
+          if(multiSearchFirstIndexCaseInsensitive(concat(' ', leftUTF8(coalesce(nullIf(SpanAttributes['url.path'], ''), nullIf(replaceRegexpOne(SpanAttributes['http.target'], '[?#].*$', ''), ''), nullIf(path(SpanAttributes['url.full']), ''), nullIf(path(SpanAttributes['http.url']), ''), ''), 512), ' ', leftUTF8(coalesce(nullIf(SpanAttributes['url.query'], ''), nullIf(extract(SpanAttributes['http.target'], '\\?(.*)'), ''), ''), 1024)), ['/.env', '/.aws/', '/.ssh/', '/id_rsa', '/.npmrc', '/.htpasswd', '/.docker/config.json', '/.vscode/sftp.json', '/.s3cfg', '/wp-config.php', '/.git/', '/.svn/', '/.hg/', '/.ds_store', ' /actuator/env', ' /actuator/heapdump', ' /actuator/configprops', ' /actuator/gateway', ' /server-status', ' /server-info', 'phpinfo', '/info.php', ' /_profiler', ' /debug/pprof', ' /telescope/requests', '../', '..%2f', '%2e%2e', '..%5c', '%252e%252e', '/etc/passwd', '/proc/self/environ', 'win.ini', '/phpmyadmin', '/pma/', '/adminer', '/vendor/phpunit', 'eval-stdin.php', '/boaform', '/hnap1', '/goform/', '/cgi-bin/luci']) > 0, arrayElement(['/.env', '/.aws/', '/.ssh/', '/id_rsa', '/.npmrc', '/.htpasswd', '/.docker/config.json', '/.vscode/sftp.json', '/.s3cfg', '/wp-config.php', '/.git/', '/.svn/', '/.hg/', '/.ds_store', '/actuator/env', '/actuator/heapdump', '/actuator/configprops', '/actuator/gateway', '/server-status', '/server-info', 'phpinfo', '/info.php', '/_profiler', '/debug/pprof', '/telescope/requests', '../', '..%2f', '%2e%2e', '..%5c', '%252e%252e', '/etc/passwd', '/proc/self/environ', 'win.ini', '/phpmyadmin', '/pma/', '/adminer', '/vendor/phpunit', 'eval-stdin.php', '/boaform', '/hnap1', '/goform/', '/cgi-bin/luci'], multiSearchFirstIndexCaseInsensitive(concat(' ', leftUTF8(coalesce(nullIf(SpanAttributes['url.path'], ''), nullIf(replaceRegexpOne(SpanAttributes['http.target'], '[?#].*$', ''), ''), nullIf(path(SpanAttributes['url.full']), ''), nullIf(path(SpanAttributes['http.url']), ''), ''), 512), ' ', leftUTF8(coalesce(nullIf(SpanAttributes['url.query'], ''), nullIf(extract(SpanAttributes['http.target'], '\\?(.*)'), ''), ''), 1024)), ['/.env', '/.aws/', '/.ssh/', '/id_rsa', '/.npmrc', '/.htpasswd', '/.docker/config.json', '/.vscode/sftp.json', '/.s3cfg', '/wp-config.php', '/.git/', '/.svn/', '/.hg/', '/.ds_store', ' /actuator/env', ' /actuator/heapdump', ' /actuator/configprops', ' /actuator/gateway', ' /server-status', ' /server-info', 'phpinfo', '/info.php', ' /_profiler', ' /debug/pprof', ' /telescope/requests', '../', '..%2f', '%2e%2e', '..%5c', '%252e%252e', '/etc/passwd', '/proc/self/environ', 'win.ini', '/phpmyadmin', '/pma/', '/adminer', '/vendor/phpunit', 'eval-stdin.php', '/boaform', '/hnap1', '/goform/', '/cgi-bin/luci'])), arrayElement(['/wp-admin', '/wp-login.php', '/xmlrpc.php', '/wp-includes/', '/wp-content/plugins/'], multiSearchFirstIndexCaseInsensitive(concat(' ', leftUTF8(coalesce(nullIf(SpanAttributes['url.path'], ''), nullIf(replaceRegexpOne(SpanAttributes['http.target'], '[?#].*$', ''), ''), nullIf(path(SpanAttributes['url.full']), ''), nullIf(path(SpanAttributes['http.url']), ''), ''), 512), ' ', leftUTF8(coalesce(nullIf(SpanAttributes['url.query'], ''), nullIf(extract(SpanAttributes['http.target'], '\\?(.*)'), ''), ''), 1024)), ['/wp-admin', '/wp-login.php', '/xmlrpc.php', '/wp-includes/', '/wp-content/plugins/']))) AS Signature,
+          arrayElement(['ZGrab', 'Masscan', 'Nuclei', 'sqlmap', 'Nikto', 'Nmap', 'Gobuster', 'DirBuster', 'ffuf', 'WPScan', 'WhatWeb', 'Acunetix', 'Nessus', 'Censys', 'Palo Alto Expanse', 'LeakIX', 'LeakIX', 'Modat', 'Driftnet'], multiSearchFirstIndexCaseInsensitive(coalesce(nullIf(SpanAttributes['user_agent.original'], ''), nullIf(SpanAttributes['http.user_agent'], ''), ''), ['zgrab', 'masscan', 'nuclei', 'sqlmap', 'nikto', 'nmap', 'gobuster', 'dirbuster', 'fuzz faster u fool', 'wpscan', 'whatweb', 'acunetix', 'nessus', 'censysinspect', 'palo alto networks', 'l9explore', 'l9tcpid', 'modatscanner', 'internetmeasurement'])) AS Scanner,
+          leftUTF8(lower(replaceRegexpOne(coalesce(nullIf(SpanAttributes['server.address'], ''), nullIf(SpanAttributes['http.host'], ''), nullIf(SpanAttributes['net.host.name'], ''), nullIf(domain(SpanAttributes['url.full']), ''), nullIf(domain(SpanAttributes['http.url']), ''), ''), ':[0-9]+$', '')), 255) AS Host,
+          leftUTF8(coalesce(nullIf(SpanAttributes['url.path'], ''), nullIf(replaceRegexpOne(SpanAttributes['http.target'], '[?#].*$', ''), ''), nullIf(path(SpanAttributes['url.full']), ''), nullIf(path(SpanAttributes['http.url']), ''), ''), 512) AS Path,
+          toUInt16OrZero(coalesce(nullIf(SpanAttributes['http.response.status_code'], ''), nullIf(SpanAttributes['http.status_code'], ''), '')) AS HttpStatus,
+          leftUTF8(coalesce(nullIf(SpanAttributes['client.address'], ''), nullIf(SpanAttributes['http.client_ip'], ''), nullIf(SpanAttributes['net.peer.ip'], ''), ''), 64) AS ClientAddress,
+          leftUTF8(coalesce(nullIf(SpanAttributes['user_agent.original'], ''), nullIf(SpanAttributes['http.user_agent'], ''), ''), 256) AS UserAgent
+        FROM traces
+        WHERE SpanKind = 'Server'
+          AND (multiSearchFirstIndexCaseInsensitive(concat(' ', leftUTF8(coalesce(nullIf(SpanAttributes['url.path'], ''), nullIf(replaceRegexpOne(SpanAttributes['http.target'], '[?#].*$', ''), ''), nullIf(path(SpanAttributes['url.full']), ''), nullIf(path(SpanAttributes['http.url']), ''), ''), 512), ' ', leftUTF8(coalesce(nullIf(SpanAttributes['url.query'], ''), nullIf(extract(SpanAttributes['http.target'], '\\?(.*)'), ''), ''), 1024)), ['/.env', '/.aws/', '/.ssh/', '/id_rsa', '/.npmrc', '/.htpasswd', '/.docker/config.json', '/.vscode/sftp.json', '/.s3cfg', '/wp-config.php', '/.git/', '/.svn/', '/.hg/', '/.ds_store', ' /actuator/env', ' /actuator/heapdump', ' /actuator/configprops', ' /actuator/gateway', ' /server-status', ' /server-info', 'phpinfo', '/info.php', ' /_profiler', ' /debug/pprof', ' /telescope/requests', '../', '..%2f', '%2e%2e', '..%5c', '%252e%252e', '/etc/passwd', '/proc/self/environ', 'win.ini', '/phpmyadmin', '/pma/', '/adminer', '/vendor/phpunit', 'eval-stdin.php', '/boaform', '/hnap1', '/goform/', '/cgi-bin/luci']) > 0 OR multiSearchFirstIndexCaseInsensitive(concat(' ', leftUTF8(coalesce(nullIf(SpanAttributes['url.path'], ''), nullIf(replaceRegexpOne(SpanAttributes['http.target'], '[?#].*$', ''), ''), nullIf(path(SpanAttributes['url.full']), ''), nullIf(path(SpanAttributes['http.url']), ''), ''), 512), ' ', leftUTF8(coalesce(nullIf(SpanAttributes['url.query'], ''), nullIf(extract(SpanAttributes['http.target'], '\\?(.*)'), ''), ''), 1024)), ['/wp-admin', '/wp-login.php', '/xmlrpc.php', '/wp-includes/', '/wp-content/plugins/']) > 0 OR multiSearchFirstIndexCaseInsensitive(coalesce(nullIf(SpanAttributes['user_agent.original'], ''), nullIf(SpanAttributes['http.user_agent'], ''), ''), ['zgrab', 'masscan', 'nuclei', 'sqlmap', 'nikto', 'nmap', 'gobuster', 'dirbuster', 'fuzz faster u fool', 'wpscan', 'whatweb', 'acunetix', 'nessus', 'censysinspect', 'palo alto networks', 'l9explore', 'l9tcpid', 'modatscanner', 'internetmeasurement']) > 0)
+          AND leftUTF8(coalesce(nullIf(SpanAttributes['url.path'], ''), nullIf(replaceRegexpOne(SpanAttributes['http.target'], '[?#].*$', ''), ''), nullIf(path(SpanAttributes['url.full']), ''), nullIf(path(SpanAttributes['http.url']), ''), ''), 512) != '';
+
-- @@ 2086,0
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS service_runtimes_hourly_mv TO service_runtimes_hourly AS
+SELECT
+          OrgId,
+          toStartOfHour(toDateTime(Timestamp)) AS Hour,
+          ServiceName,
+          coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv,
+          leftUTF8(ResourceAttributes['process.runtime.name'], 64) AS RuntimeName,
+          leftUTF8(ResourceAttributes['process.runtime.version'], 64) AS RuntimeVersion,
+          leftUTF8(ResourceAttributes['process.executable.name'], 64) AS ExecutableName,
+          leftUTF8(ResourceAttributes['telemetry.sdk.language'], 64) AS SdkLanguage,
+          leftUTF8(ResourceAttributes['telemetry.sdk.name'], 64) AS SdkName,
+          leftUTF8(ResourceAttributes['telemetry.sdk.version'], 64) AS SdkVersion,
+          count() AS SpanCount
+        FROM traces
+        WHERE ServiceName != ''
+        GROUP BY OrgId, Hour, ServiceName, DeploymentEnv, RuntimeName, RuntimeVersion, ExecutableName, SdkLanguage, SdkName, SdkVersion;
-- === v43 ===
-- @@ 2,2
+-- projectRevision: 1f582ef50c51db2ab6433cc3bb08ca60888dd86b2d1a34b83ff26481fad1039f
+-- localSchemaVersion: 43
-- @@ 1257,1
+                kv -> concat(kv.1, '=', replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(kv.2, '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '[0-9a-fA-F-]{6,}|[0-9]+', '#')),
-- @@ 1276,1
+              replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(substringUTF8(_msgText, 1, 1000), '\\x1b\\[[0-9;]*m', ''), '^((\\[Error\\]|[\\s\\S]*?DB::Exception:)[\\s\\S]*?)( [Ii]n scope | [Ww]hile processing )[\\s\\S]*', '\\1'), 'RouteNotFound \\(([A-Z]+) [^ \\t\\r\\n]*\\)', 'RouteNotFound (\\1 PATH)'), '\\bCannot (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) /[^ \\t\\r\\n]*', 'Cannot \\1 PATH'), '\\bRoute (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS):/[^ \\t\\r\\n]* not found', 'Route \\1:PATH not found'), 'No route found for "([A-Z]+) [^"\\r\\n]*"', 'No route found for "\\1 PATH"'), '(^|[ \\t\\r\\n\'"(`=])~/[^ \'"`:,)]*', '\\1PATH'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '\\b[a-z]{2,8}_[a-z]*[A-Z0-9][A-Za-z0-9]{8,}\\b', 'ID'), '\\b[0-9A-HJKMNP-TV-Z]{26}\\b', 'ID'), '\\b(HTTP|[Ss]tatus_?[Cc]ode|[Ss]tatus|returned|code|failed|failed with)(:? ?|=)([1-4][0-9][0-9]|500)\\b', '\\1\\2§\\3'), '\\b(HTTP|[Ss]tatus_?[Cc]ode|[Ss]tatus|returned|code|failed|failed with)(:? ?|=)5(0[1-9]|[1-9][0-9])\\b', '\\1\\2§5xx'), '(^|[^§0-9A-Za-z_.])([1-4][0-9][0-9]|500) (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) ', '\\1§\\2 \\3 '), '(^|[^§0-9A-Za-z_.])5(0[1-9]|[1-9][0-9]) (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) ', '\\1§5xx \\3 '), '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/[^/? \\t\\r\\n\'"`:,)]*[~@%$][^/? \\t\\r\\n\'"`:,)]*', '/#'), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '\'[^\' ]*/[^\' ]*\'|\'[^\' ]{25,}\'', '\'#\''), '"[^" ]*/[^" ]*"|"[^" ]{25,}"', '"#"'), '`[^` ]*/[^` ]*`|`[^` ]{25,}`', '`#`'), '(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{20,})', '\\1⟦\\2⟧'), '⟦([^⟧0-9]*)⟧', '\\1'), '⟦([^⟧A-Z]*)⟧', '\\1'), '⟦([^⟧a-z]*)⟧', '\\1'), '⟦[^⟧]*⟧', '#'), '(§[1-4][0-9][0-9]|§500|§5xx)|[0-9a-fA-F-]{6,}|[0-9]+', '\\1#'), '§([1-4][0-9][0-9]|500|5xx)#', '\\1'),
-- @@ 1293,0
+          arrayFilter(
+            line -> match(line, '^[ \\t]*at |^[ \\t]*File "|^[ \\t]+from [^ ]+:[0-9]+|^[^ \\t@{"\\[]+@[^ \\t]*:[0-9]+|^[ \\t]*[^ \\t@{"\\[]*@([a-z][a-z0-9+.-]*:)?/[^ \\t]*:[0-9]+|^[ \\t]+[^ \\t]+\\.(go|rs):[0-9]+|^[0-9]+ +\\S.* +0x[0-9a-fA-F]+')
+              AND position(line, '(definition)') = 0
+              AND NOT match(line, '^[ \\t]*at \\[')
+              AND NOT match(line, '^[ \\t]*at ([^(:]|:[^0-9])*:?$'),
+            splitByChar('\n', _exStack)
+          ) AS _frameLines,
-- @@ 1294,7
+            -- Python prints the outermost frame first: read it from the raise site.
+            if(match(_frameLines[1], '^[ \\t]*File "'), arrayReverse(_frameLines), _frameLines),
-- @@ 1311,1
+            line -> replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(line, '@v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*', '@#'), '\\(index [0-9]+\\)', '(index #)'), 'file:///bundle/', ''), 'https?://[^/ )]+', ''), '(^|[ \\t("@])(file://)?([/.][^ \\t()"]*)?/(node_modules|site-packages|dist-packages|gems|pkg/mod)/', '\\1\\4/'), '([/-])v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*/', '\\1#/'), '(/python)[0-9]+\\.[0-9]+/', '\\1#/'), '(/\\$bunfs|[A-Z]:/~BUN)/root/', ''), '(\\$\\$Lambda|\\$Proxy|jdk\\.proxy|Generated[A-Za-z]*Accessor)\\$?[0-9]+', '\\1'), '(\\$(HibernateProxy|ByteBuddy|MockitoMock))\\$[A-Za-z0-9]+', '\\1'), '(-[A-Za-z0-9_-]{8})+\\.js', '.js'), '(-[A-Za-z0-9_-]{8})+\\.css', '.css'), '(/_astro/[^/ ).]+)\\.[A-Za-z0-9_-]{8}\\.js', '\\1.js'), ':[0-9]+|line [0-9]+|0x[0-9a-fA-F]+|[0-9a-fA-F]{8,}|[0-9]{6,}', ''),
-- @@ 1319,0
+          -- Only string values: JSONExtractString renders a number or an object
+          -- as its JSON text, which titled `{"error":{"code":5}}` with the object.
-- @@ 1320,7
+            JSONType(_msgText, 'title') = 'String' AND JSONExtractString(_msgText, 'title') != '', JSONExtractString(_msgText, 'title'),
+            JSONType(_msgText, 'message') = 'String' AND JSONExtractString(_msgText, 'message') != '', JSONExtractString(_msgText, 'message'),
+            JSONType(_msgText, 'error') = 'String' AND JSONExtractString(_msgText, 'error') != '', JSONExtractString(_msgText, 'error'),
+            JSONType(_msgText, '_tag') = 'String' AND JSONExtractString(_msgText, '_tag') != '', JSONExtractString(_msgText, '_tag'),
+            JSONType(_msgText, 'reason') = 'String' AND JSONExtractString(_msgText, 'reason') != '', JSONExtractString(_msgText, 'reason'),
+            JSONType(_msgText, 'name') = 'String' AND JSONExtractString(_msgText, 'name') != '', JSONExtractString(_msgText, 'name'),
+            JSONType(_msgText, 'type') = 'String' AND JSONExtractString(_msgText, 'type') != '', extract(JSONExtractString(_msgText, 'type'), '([^/]+)$'),
-- @@ 1338,5
+            -- UTF8 variants throughout: a byte cut split a character and
+            -- left U+FFFD at the end of a non-ASCII title.
+            leftUTF8(_msgText, multiIf(
+              positionUTF8(_msgText, ': ')  > 3, toInt64(positionUTF8(_msgText, ': '))  - 1,
+              positionUTF8(_msgText, ' (')  > 3, toInt64(positionUTF8(_msgText, ' (')) - 1,
+              positionUTF8(_msgText, '\n') > 3, toInt64(positionUTF8(_msgText, '\n')) - 1,
+              150
-- @@ 1419,1
+                kv -> concat(kv.1, '=', replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(kv.2, '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '[0-9a-fA-F-]{6,}|[0-9]+', '#')),
-- @@ 1438,1
+              replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(substringUTF8(_msgText, 1, 1000), '\\x1b\\[[0-9;]*m', ''), '^((\\[Error\\]|[\\s\\S]*?DB::Exception:)[\\s\\S]*?)( [Ii]n scope | [Ww]hile processing )[\\s\\S]*', '\\1'), 'RouteNotFound \\(([A-Z]+) [^ \\t\\r\\n]*\\)', 'RouteNotFound (\\1 PATH)'), '\\bCannot (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) /[^ \\t\\r\\n]*', 'Cannot \\1 PATH'), '\\bRoute (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS):/[^ \\t\\r\\n]* not found', 'Route \\1:PATH not found'), 'No route found for "([A-Z]+) [^"\\r\\n]*"', 'No route found for "\\1 PATH"'), '(^|[ \\t\\r\\n\'"(`=])~/[^ \'"`:,)]*', '\\1PATH'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '\\b[a-z]{2,8}_[a-z]*[A-Z0-9][A-Za-z0-9]{8,}\\b', 'ID'), '\\b[0-9A-HJKMNP-TV-Z]{26}\\b', 'ID'), '\\b(HTTP|[Ss]tatus_?[Cc]ode|[Ss]tatus|returned|code|failed|failed with)(:? ?|=)([1-4][0-9][0-9]|500)\\b', '\\1\\2§\\3'), '\\b(HTTP|[Ss]tatus_?[Cc]ode|[Ss]tatus|returned|code|failed|failed with)(:? ?|=)5(0[1-9]|[1-9][0-9])\\b', '\\1\\2§5xx'), '(^|[^§0-9A-Za-z_.])([1-4][0-9][0-9]|500) (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) ', '\\1§\\2 \\3 '), '(^|[^§0-9A-Za-z_.])5(0[1-9]|[1-9][0-9]) (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) ', '\\1§5xx \\3 '), '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/[^/? \\t\\r\\n\'"`:,)]*[~@%$][^/? \\t\\r\\n\'"`:,)]*', '/#'), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '\'[^\' ]*/[^\' ]*\'|\'[^\' ]{25,}\'', '\'#\''), '"[^" ]*/[^" ]*"|"[^" ]{25,}"', '"#"'), '`[^` ]*/[^` ]*`|`[^` ]{25,}`', '`#`'), '(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{20,})', '\\1⟦\\2⟧'), '⟦([^⟧0-9]*)⟧', '\\1'), '⟦([^⟧A-Z]*)⟧', '\\1'), '⟦([^⟧a-z]*)⟧', '\\1'), '⟦[^⟧]*⟧', '#'), '(§[1-4][0-9][0-9]|§500|§5xx)|[0-9a-fA-F-]{6,}|[0-9]+', '\\1#'), '§([1-4][0-9][0-9]|500|5xx)#', '\\1'),
-- @@ 1455,0
+          arrayFilter(
+            line -> match(line, '^[ \\t]*at |^[ \\t]*File "|^[ \\t]+from [^ ]+:[0-9]+|^[^ \\t@{"\\[]+@[^ \\t]*:[0-9]+|^[ \\t]*[^ \\t@{"\\[]*@([a-z][a-z0-9+.-]*:)?/[^ \\t]*:[0-9]+|^[ \\t]+[^ \\t]+\\.(go|rs):[0-9]+|^[0-9]+ +\\S.* +0x[0-9a-fA-F]+')
+              AND position(line, '(definition)') = 0
+              AND NOT match(line, '^[ \\t]*at \\[')
+              AND NOT match(line, '^[ \\t]*at ([^(:]|:[^0-9])*:?$'),
+            splitByChar('\n', _exStack)
+          ) AS _frameLines,
-- @@ 1456,7
+            -- Python prints the outermost frame first: read it from the raise site.
+            if(match(_frameLines[1], '^[ \\t]*File "'), arrayReverse(_frameLines), _frameLines),
-- @@ 1473,1
+            line -> replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(line, '@v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*', '@#'), '\\(index [0-9]+\\)', '(index #)'), 'file:///bundle/', ''), 'https?://[^/ )]+', ''), '(^|[ \\t("@])(file://)?([/.][^ \\t()"]*)?/(node_modules|site-packages|dist-packages|gems|pkg/mod)/', '\\1\\4/'), '([/-])v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*/', '\\1#/'), '(/python)[0-9]+\\.[0-9]+/', '\\1#/'), '(/\\$bunfs|[A-Z]:/~BUN)/root/', ''), '(\\$\\$Lambda|\\$Proxy|jdk\\.proxy|Generated[A-Za-z]*Accessor)\\$?[0-9]+', '\\1'), '(\\$(HibernateProxy|ByteBuddy|MockitoMock))\\$[A-Za-z0-9]+', '\\1'), '(-[A-Za-z0-9_-]{8})+\\.js', '.js'), '(-[A-Za-z0-9_-]{8})+\\.css', '.css'), '(/_astro/[^/ ).]+)\\.[A-Za-z0-9_-]{8}\\.js', '\\1.js'), ':[0-9]+|line [0-9]+|0x[0-9a-fA-F]+|[0-9a-fA-F]{8,}|[0-9]{6,}', ''),
-- @@ 1481,0
+          -- Only string values: JSONExtractString renders a number or an object
+          -- as its JSON text, which titled `{"error":{"code":5}}` with the object.
-- @@ 1482,7
+            JSONType(_msgText, 'title') = 'String' AND JSONExtractString(_msgText, 'title') != '', JSONExtractString(_msgText, 'title'),
+            JSONType(_msgText, 'message') = 'String' AND JSONExtractString(_msgText, 'message') != '', JSONExtractString(_msgText, 'message'),
+            JSONType(_msgText, 'error') = 'String' AND JSONExtractString(_msgText, 'error') != '', JSONExtractString(_msgText, 'error'),
+            JSONType(_msgText, '_tag') = 'String' AND JSONExtractString(_msgText, '_tag') != '', JSONExtractString(_msgText, '_tag'),
+            JSONType(_msgText, 'reason') = 'String' AND JSONExtractString(_msgText, 'reason') != '', JSONExtractString(_msgText, 'reason'),
+            JSONType(_msgText, 'name') = 'String' AND JSONExtractString(_msgText, 'name') != '', JSONExtractString(_msgText, 'name'),
+            JSONType(_msgText, 'type') = 'String' AND JSONExtractString(_msgText, 'type') != '', extract(JSONExtractString(_msgText, 'type'), '([^/]+)$'),
-- @@ 1500,5
+            -- UTF8 variants throughout: a byte cut split a character and
+            -- left U+FFFD at the end of a non-ASCII title.
+            leftUTF8(_msgText, multiIf(
+              positionUTF8(_msgText, ': ')  > 3, toInt64(positionUTF8(_msgText, ': '))  - 1,
+              positionUTF8(_msgText, ' (')  > 3, toInt64(positionUTF8(_msgText, ' (')) - 1,
+              positionUTF8(_msgText, '\n') > 3, toInt64(positionUTF8(_msgText, '\n')) - 1,
+              150
-- === v44 ===
-- @@ 2,2
+-- projectRevision: db5ce4c2cd84af2c6f5c2558cfa4b74c274bc6b03a1a06c79bf74435fffdc1c2
+-- localSchemaVersion: 44
-- @@ 1257,1
+                kv -> concat(kv.1, '=', if(
+                  kv.1 = 'type',
+                  replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(kv.2, '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '[0-9a-fA-F-]{6,}|[0-9]+', '#'),
+                  replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(kv.2, '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '"[^" ]*/[^" ]*"', '"#"'), '[0-9a-fA-F-]{6,}|[0-9]+', '#')
+                )),
-- @@ 1276,1
+              replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(substringUTF8(_msgText, 1, 1000), '\\x1b\\[[0-9;]*m', ''), '^((\\[Error\\]|[\\s\\S]*?DB::Exception:)[\\s\\S]*?)( [Ii]n scope | [Ww]hile processing )[\\s\\S]*', '\\1'), 'RouteNotFound \\(([A-Z]+) [^ \\t\\r\\n]*\\)?', 'RouteNotFound (\\1 PATH)'), '^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) /[^ \\t\\r\\n]* not found([\\r\\n]|$)', '\\1 PATH not found\\2'), '\\bCannot (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) /[^ \\t\\r\\n]*', 'Cannot \\1 PATH'), '\\bRoute (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS):/[^ \\t\\r\\n]* not found', 'Route \\1:PATH not found'), 'No route found for "([A-Z]+) [^"\\r\\n]*"', 'No route found for "\\1 PATH"'), '(^|[ \\t\\r\\n\'"(`=])~/[^ \'"`:,)]*', '\\1PATH'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '\\b[a-z]{2,8}_[a-z]*[A-Z0-9][A-Za-z0-9]{8,}\\b', 'ID'), '\\b[0-9A-HJKMNP-TV-Z]{26}\\b', 'ID'), '\\b(HTTP|[Ss]tatus_?[Cc]ode|[Ss]tatus|returned|code|failed|failed with)(:? ?|=)([1-4][0-9][0-9]|500)\\b', '\\1\\2§\\3'), '\\b(HTTP|[Ss]tatus_?[Cc]ode|[Ss]tatus|returned|code|failed|failed with)(:? ?|=)5(0[1-9]|[1-9][0-9])\\b', '\\1\\2§5xx'), '(^|[^§0-9A-Za-z_.])([1-4][0-9][0-9]|500) (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) ', '\\1§\\2 \\3 '), '(^|[^§0-9A-Za-z_.])5(0[1-9]|[1-9][0-9]) (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) ', '\\1§5xx \\3 '), '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/[^/? \\t\\r\\n\'"`:,)]*[~@%$][^/? \\t\\r\\n\'"`:,)]*', '/#'), '\'[^\' ]*([.][.][.]|[*]{3,})[^\' ]*\'', '\'#\''), '"[^" ]*([.][.][.]|[*]{3,})[^" ]*"', '"#"'), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '\'[^\' ]*/[^\' ]*\'|\'[^\' ]{25,}\'', '\'#\''), '"[^" ]*/[^" ]*"|"[^" ]{25,}"', '"#"'), '`[^` ]*/[^` ]*`|`[^` ]{25,}`', '`#`'), '(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{20,})', '\\1⟦\\2⟧'), '⟦([^⟧0-9]*)⟧', '\\1'), '⟦([^⟧A-Z]*)⟧', '\\1'), '⟦([^⟧a-z]*)⟧', '\\1'), '⟦[^⟧]*⟧', '#'), '(§[1-4][0-9][0-9]|§500|§5xx)|[0-9a-fA-F-]{6,}|[0-9]+', '\\1#'), '§([1-4][0-9][0-9]|500|5xx)#', '\\1'),
-- @@ 1297,1
+              AND NOT match(line, '^[ \\t]*at ([^(:]|:[^0-9])*:?$')
+              AND NOT match(line, '^[ \\t]*at ([^(]* \\()?(<anonymous>\\)?$|native(:|\\)|$)|node:|ext:)'),
-- @@ 1300,7
-- @@ 1314,1
+            arraySlice(
+              -- Python prints the outermost frame first: read it from the raise site.
+              if(match(_frameLines[1], '^[ \\t]*File "'), arrayReverse(_frameLines), _frameLines),
+              1, 10
+            )
+          ) AS _normFrames,
+          arraySlice(
+            -- A repeat (two anonymous closures in one bundle, or recursion) collapses
+            -- so it does not use up the frames the hash keeps.
+            arrayFilter((frame, i) -> i = 1 OR frame != _normFrames[i - 1], _normFrames, arrayEnumerate(_normFrames)),
+            -- A namespaced type plus its message names one failure: keep only the
+            -- throw site. With no message the frames are all that is left; keep 3.
+            1, if(position(_exType, '/') > 0 AND _msgSig != '', 1, 3)
-- @@ 1425,1
+                kv -> concat(kv.1, '=', if(
+                  kv.1 = 'type',
+                  replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(kv.2, '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '[0-9a-fA-F-]{6,}|[0-9]+', '#'),
+                  replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(kv.2, '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '"[^" ]*/[^" ]*"', '"#"'), '[0-9a-fA-F-]{6,}|[0-9]+', '#')
+                )),
-- @@ 1444,1
+              replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(substringUTF8(_msgText, 1, 1000), '\\x1b\\[[0-9;]*m', ''), '^((\\[Error\\]|[\\s\\S]*?DB::Exception:)[\\s\\S]*?)( [Ii]n scope | [Ww]hile processing )[\\s\\S]*', '\\1'), 'RouteNotFound \\(([A-Z]+) [^ \\t\\r\\n]*\\)?', 'RouteNotFound (\\1 PATH)'), '^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) /[^ \\t\\r\\n]* not found([\\r\\n]|$)', '\\1 PATH not found\\2'), '\\bCannot (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) /[^ \\t\\r\\n]*', 'Cannot \\1 PATH'), '\\bRoute (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS):/[^ \\t\\r\\n]* not found', 'Route \\1:PATH not found'), 'No route found for "([A-Z]+) [^"\\r\\n]*"', 'No route found for "\\1 PATH"'), '(^|[ \\t\\r\\n\'"(`=])~/[^ \'"`:,)]*', '\\1PATH'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '\\b[a-z]{2,8}_[a-z]*[A-Z0-9][A-Za-z0-9]{8,}\\b', 'ID'), '\\b[0-9A-HJKMNP-TV-Z]{26}\\b', 'ID'), '\\b(HTTP|[Ss]tatus_?[Cc]ode|[Ss]tatus|returned|code|failed|failed with)(:? ?|=)([1-4][0-9][0-9]|500)\\b', '\\1\\2§\\3'), '\\b(HTTP|[Ss]tatus_?[Cc]ode|[Ss]tatus|returned|code|failed|failed with)(:? ?|=)5(0[1-9]|[1-9][0-9])\\b', '\\1\\2§5xx'), '(^|[^§0-9A-Za-z_.])([1-4][0-9][0-9]|500) (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) ', '\\1§\\2 \\3 '), '(^|[^§0-9A-Za-z_.])5(0[1-9]|[1-9][0-9]) (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) ', '\\1§5xx \\3 '), '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/[^/? \\t\\r\\n\'"`:,)]*[~@%$][^/? \\t\\r\\n\'"`:,)]*', '/#'), '\'[^\' ]*([.][.][.]|[*]{3,})[^\' ]*\'', '\'#\''), '"[^" ]*([.][.][.]|[*]{3,})[^" ]*"', '"#"'), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '\'[^\' ]*/[^\' ]*\'|\'[^\' ]{25,}\'', '\'#\''), '"[^" ]*/[^" ]*"|"[^" ]{25,}"', '"#"'), '`[^` ]*/[^` ]*`|`[^` ]{25,}`', '`#`'), '(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{20,})', '\\1⟦\\2⟧'), '⟦([^⟧0-9]*)⟧', '\\1'), '⟦([^⟧A-Z]*)⟧', '\\1'), '⟦([^⟧a-z]*)⟧', '\\1'), '⟦[^⟧]*⟧', '#'), '(§[1-4][0-9][0-9]|§500|§5xx)|[0-9a-fA-F-]{6,}|[0-9]+', '\\1#'), '§([1-4][0-9][0-9]|500|5xx)#', '\\1'),
-- @@ 1465,1
+              AND NOT match(line, '^[ \\t]*at ([^(:]|:[^0-9])*:?$')
+              AND NOT match(line, '^[ \\t]*at ([^(]* \\()?(<anonymous>\\)?$|native(:|\\)|$)|node:|ext:)'),
-- @@ 1468,7
-- @@ 1482,1
+            arraySlice(
+              -- Python prints the outermost frame first: read it from the raise site.
+              if(match(_frameLines[1], '^[ \\t]*File "'), arrayReverse(_frameLines), _frameLines),
+              1, 10
+            )
+          ) AS _normFrames,
+          arraySlice(
+            -- A repeat (two anonymous closures in one bundle, or recursion) collapses
+            -- so it does not use up the frames the hash keeps.
+            arrayFilter((frame, i) -> i = 1 OR frame != _normFrames[i - 1], _normFrames, arrayEnumerate(_normFrames)),
+            -- A namespaced type plus its message names one failure: keep only the
+            -- throw site. With no message the frames are all that is left; keep 3.
+            1, if(position(_exType, '/') > 0 AND _msgSig != '', 1, 3)
-- === v45 ===
-- @@ 2,2
+-- projectRevision: 921292d25df36c7911c50d4b89dd60dd49a1803717a84c4ef401808b7e5d90ea
+-- localSchemaVersion: 45
-- @@ 1280,1
+              replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(substringUTF8(_msgText, 1, 1000), '\\x1b\\[[0-9;]*m', ''), '^((\\[Error\\]|[\\s\\S]*?DB::Exception:)[\\s\\S]*?)( [Ii]n scope | [Ww]hile processing )[\\s\\S]*', '\\1'), 'RouteNotFound \\(([A-Z]+) [^ \\t\\r\\n]*\\)?', 'RouteNotFound (\\1 PATH)'), '^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) /[^ \\t\\r\\n]* not found([\\r\\n]|$)', '\\1 PATH not found\\2'), '\\bCannot (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) /[^ \\t\\r\\n]*', 'Cannot \\1 PATH'), '\\bRoute (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS):/[^ \\t\\r\\n]* not found', 'Route \\1:PATH not found'), 'No route found for "([A-Z]+) [^"\\r\\n]*"', 'No route found for "\\1 PATH"'), '(^|[ \\t\\r\\n\'"(`=])~/[^ \'"`:,)]*', '\\1PATH'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '\\b[a-z]{2,8}_[a-z]*[A-Z0-9][A-Za-z0-9]{8,}\\b', 'ID'), '\\b[0-9A-HJKMNP-TV-Z]{26}\\b', 'ID'), '\\b(HTTP|[Ss]tatus_?[Cc]ode|[Ss]tatus|returned|code|failed|failed with)(:? ?|=)([1-4][0-9][0-9]|500)\\b', '\\1\\2§\\3'), '\\b(HTTP|[Ss]tatus_?[Cc]ode|[Ss]tatus|returned|code|failed|failed with)(:? ?|=)5(0[1-9]|[1-9][0-9])\\b', '\\1\\2§5xx'), '(^|[^§0-9A-Za-z_.])([1-4][0-9][0-9]|500) (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) ', '\\1§\\2 \\3 '), '(^|[^§0-9A-Za-z_.])5(0[1-9]|[1-9][0-9]) (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) ', '\\1§5xx \\3 '), '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/[^/? \\t\\r\\n\'"`:,)]*[~@%$][^/? \\t\\r\\n\'"`:,)]*', '/#'), '\'[^\' ]*([.][.][.]|[*]{3,})[^\' ]*\'', '\'#\''), '"[^" ]*([.][.][.]|[*]{3,})[^" ]*"', '"#"'), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '\'[^\' ]*/[^\' ]*\'|\'[^\' ]{25,}\'', '\'#\''), '"[^" ]*/[^" ]*"|"[^" ]{25,}"', '"#"'), '`[^` ]*/[^` ]*`|`[^` ]{25,}`', '`#`'), '(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{20,})', '\\1⟦\\2⟧'), '⟦([^⟧0-9]*)⟧', '\\1'), '⟦([^⟧A-Z]*)⟧', '\\1'), '⟦([^⟧a-z]*)⟧', '\\1'), '⟦[^⟧]*⟧', '#'), '(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{10,})', '\\1⟦\\2⟧'), '⟦([^⟧]*[_-][^⟧]*)⟧', '\\1'), '⟦(0[xX][0-9a-fA-F]*)⟧', '\\1'), '⟦([^⟧]*[a-z][^⟧]*[A-Z][^⟧]*)⟧', '\\1'), '⟦([^⟧]*[A-Z][^⟧]*[a-z][^⟧]*)⟧', '\\1'), '⟦[^⟧]*[0-9][A-Za-z]+[0-9]+[A-Za-z]+[0-9][^⟧]*⟧', '#'), '⟦([^⟧]*)⟧', '\\1'), '(§[1-4][0-9][0-9]|§500|§5xx)|[0-9a-fA-F-]{6,}|[0-9]+', '\\1#'), '§([1-4][0-9][0-9]|500|5xx)#', '\\1'),
-- @@ 1458,1
+              replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(substringUTF8(_msgText, 1, 1000), '\\x1b\\[[0-9;]*m', ''), '^((\\[Error\\]|[\\s\\S]*?DB::Exception:)[\\s\\S]*?)( [Ii]n scope | [Ww]hile processing )[\\s\\S]*', '\\1'), 'RouteNotFound \\(([A-Z]+) [^ \\t\\r\\n]*\\)?', 'RouteNotFound (\\1 PATH)'), '^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) /[^ \\t\\r\\n]* not found([\\r\\n]|$)', '\\1 PATH not found\\2'), '\\bCannot (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) /[^ \\t\\r\\n]*', 'Cannot \\1 PATH'), '\\bRoute (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS):/[^ \\t\\r\\n]* not found', 'Route \\1:PATH not found'), 'No route found for "([A-Z]+) [^"\\r\\n]*"', 'No route found for "\\1 PATH"'), '(^|[ \\t\\r\\n\'"(`=])~/[^ \'"`:,)]*', '\\1PATH'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '\\b[a-z]{2,8}_[a-z]*[A-Z0-9][A-Za-z0-9]{8,}\\b', 'ID'), '\\b[0-9A-HJKMNP-TV-Z]{26}\\b', 'ID'), '\\b(HTTP|[Ss]tatus_?[Cc]ode|[Ss]tatus|returned|code|failed|failed with)(:? ?|=)([1-4][0-9][0-9]|500)\\b', '\\1\\2§\\3'), '\\b(HTTP|[Ss]tatus_?[Cc]ode|[Ss]tatus|returned|code|failed|failed with)(:? ?|=)5(0[1-9]|[1-9][0-9])\\b', '\\1\\2§5xx'), '(^|[^§0-9A-Za-z_.])([1-4][0-9][0-9]|500) (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) ', '\\1§\\2 \\3 '), '(^|[^§0-9A-Za-z_.])5(0[1-9]|[1-9][0-9]) (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) ', '\\1§5xx \\3 '), '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/[^/? \\t\\r\\n\'"`:,)]*[~@%$][^/? \\t\\r\\n\'"`:,)]*', '/#'), '\'[^\' ]*([.][.][.]|[*]{3,})[^\' ]*\'', '\'#\''), '"[^" ]*([.][.][.]|[*]{3,})[^" ]*"', '"#"'), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '\'[^\' ]*/[^\' ]*\'|\'[^\' ]{25,}\'', '\'#\''), '"[^" ]*/[^" ]*"|"[^" ]{25,}"', '"#"'), '`[^` ]*/[^` ]*`|`[^` ]{25,}`', '`#`'), '(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{20,})', '\\1⟦\\2⟧'), '⟦([^⟧0-9]*)⟧', '\\1'), '⟦([^⟧A-Z]*)⟧', '\\1'), '⟦([^⟧a-z]*)⟧', '\\1'), '⟦[^⟧]*⟧', '#'), '(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{10,})', '\\1⟦\\2⟧'), '⟦([^⟧]*[_-][^⟧]*)⟧', '\\1'), '⟦(0[xX][0-9a-fA-F]*)⟧', '\\1'), '⟦([^⟧]*[a-z][^⟧]*[A-Z][^⟧]*)⟧', '\\1'), '⟦([^⟧]*[A-Z][^⟧]*[a-z][^⟧]*)⟧', '\\1'), '⟦[^⟧]*[0-9][A-Za-z]+[0-9]+[A-Za-z]+[0-9][^⟧]*⟧', '#'), '⟦([^⟧]*)⟧', '\\1'), '(§[1-4][0-9][0-9]|§500|§5xx)|[0-9a-fA-F-]{6,}|[0-9]+', '\\1#'), '§([1-4][0-9][0-9]|500|5xx)#', '\\1'),
-- === v46 ===
-- @@ 2,2
+-- projectRevision: 7dc2f22b1d373702d52126eb5b8d735c33b25cdd4aa317d0f50159257d1e9827
+-- localSchemaVersion: 46
-- @@ 1246,0
+          -- A user key replaces type, frames, message and salt in the hash: the
+          -- exception event's value first, then the span's. Trimmed and capped.
+          substringUTF8(
+            replaceRegexpAll(coalesce(nullIf(if(_ei > 0, EventsAttributes[_ei]['maple.fingerprint'], ''), ''), SpanAttributes['maple.fingerprint']), '^[ \\t\\n\\r]+|[ \\t\\n\\r]+$', ''),
+            1, 200
+          ) AS _customFp,
-- @@ 1382,1
+          if(
+            _customFp != '',
+            cityHash64(OrgId, ServiceName, 'maple.fingerprint', _customFp),
+            cityHash64(OrgId, ServiceName, _exType, _fpFrames, _msgSig, 'fp3')
+          ) AS FingerprintHash,
-- @@ 1424,0
+          -- A user key replaces type, frames, message and salt in the hash: the
+          -- exception event's value first, then the span's. Trimmed and capped.
+          substringUTF8(
+            replaceRegexpAll(coalesce(nullIf(if(_ei > 0, EventsAttributes[_ei]['maple.fingerprint'], ''), ''), SpanAttributes['maple.fingerprint']), '^[ \\t\\n\\r]+|[ \\t\\n\\r]+$', ''),
+            1, 200
+          ) AS _customFp,
-- @@ 1560,1
+          if(
+            _customFp != '',
+            cityHash64(OrgId, ServiceName, 'maple.fingerprint', _customFp),
+            cityHash64(OrgId, ServiceName, _exType, _fpFrames, _msgSig, 'fp3')
+          ) AS FingerprintHash,
-- === v47 ===
-- @@ 2,2
+-- projectRevision: 1edbabbf9898243822a4da9ee6ee1002d577416284d5eed397ae1bc0913e3881
+-- localSchemaVersion: 47
-- @@ 237,0
+CREATE TABLE IF NOT EXISTS error_fingerprint_lineage (
+    OrgId LowCardinality(String),
+    Minute DateTime,
+    FingerprintHash UInt64,
+    PreviousFingerprintHash UInt64
+)
+ENGINE = AggregatingMergeTree
+PARTITION BY toDate(Minute)
+ORDER BY (OrgId, Minute, FingerprintHash, PreviousFingerprintHash)
+TTL toDate(Minute) + INTERVAL 30 DAY;
+
-- @@ 1324,8
+          -- A repeat (two anonymous closures in one bundle, or recursion) collapses
+          -- so it does not use up the frames the hash keeps.
+          arrayFilter((frame, i) -> i = 1 OR frame != _normFrames[i - 1], _normFrames, arrayEnumerate(_normFrames)) AS _distinctFrames,
+          -- The application's own frames: a dependency's or a runtime's frames vary with
+          -- its internals and version. A stack with none keeps every frame.
+          arrayFilter(frame -> NOT match(frame, '(^|[ \\t("@/])(node_modules|site-packages|dist-packages|gems|pkg/mod)/|/python#/|/ruby/#/|/usr/local/go/src/|/rustc/|\\.cargo/registry/|^[ \\t]*at (java|javax|jdk|sun|kotlin|kotlinx|scala)\\.'), _distinctFrames) AS _appFrames,
+          -- A namespaced type plus its message names one failure: keep only the
+          -- throw site. With no message the frames are all that is left; keep 3.
+          if(position(_exType, '/') > 0 AND _msgSig != '', 1, 3) AS _maxFrames,
+          arraySlice(if(length(_appFrames) > 0, _appFrames, _distinctFrames), 1, _maxFrames) AS _topFrames,
-- @@ 1334,0
+          -- The previous version's frames, for the issue evaluator's re-key while a bump settles.
+          arrayStringConcat(arraySlice(_distinctFrames, 1, _maxFrames), '\n') AS _prevFpFrames,
+          if(
+            _customFp != '',
+            cityHash64(OrgId, ServiceName, 'maple.fingerprint', _customFp),
+            cityHash64(OrgId, ServiceName, _exType, _fpFrames, _msgSig, 'fp4')
+          ) AS _hash,
+          if(
+            _customFp != '',
+            _hash,
+            cityHash64(OrgId, ServiceName, _exType, _prevFpFrames, _msgSig, 'fp3')
+          ) AS _prevHash,
-- @@ 1388,5
+          _hash AS FingerprintHash,
-- @@ 1512,8
+          -- A repeat (two anonymous closures in one bundle, or recursion) collapses
+          -- so it does not use up the frames the hash keeps.
+          arrayFilter((frame, i) -> i = 1 OR frame != _normFrames[i - 1], _normFrames, arrayEnumerate(_normFrames)) AS _distinctFrames,
+          -- The application's own frames: a dependency's or a runtime's frames vary with
+          -- its internals and version. A stack with none keeps every frame.
+          arrayFilter(frame -> NOT match(frame, '(^|[ \\t("@/])(node_modules|site-packages|dist-packages|gems|pkg/mod)/|/python#/|/ruby/#/|/usr/local/go/src/|/rustc/|\\.cargo/registry/|^[ \\t]*at (java|javax|jdk|sun|kotlin|kotlinx|scala)\\.'), _distinctFrames) AS _appFrames,
+          -- A namespaced type plus its message names one failure: keep only the
+          -- throw site. With no message the frames are all that is left; keep 3.
+          if(position(_exType, '/') > 0 AND _msgSig != '', 1, 3) AS _maxFrames,
+          arraySlice(if(length(_appFrames) > 0, _appFrames, _distinctFrames), 1, _maxFrames) AS _topFrames,
-- @@ 1522,0
+          -- The previous version's frames, for the issue evaluator's re-key while a bump settles.
+          arrayStringConcat(arraySlice(_distinctFrames, 1, _maxFrames), '\n') AS _prevFpFrames,
+          if(
+            _customFp != '',
+            cityHash64(OrgId, ServiceName, 'maple.fingerprint', _customFp),
+            cityHash64(OrgId, ServiceName, _exType, _fpFrames, _msgSig, 'fp4')
+          ) AS _hash,
+          if(
+            _customFp != '',
+            _hash,
+            cityHash64(OrgId, ServiceName, _exType, _prevFpFrames, _msgSig, 'fp3')
+          ) AS _prevHash,
-- @@ 1576,5
+          _hash AS FingerprintHash,
-- @@ 1602,0
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS error_fingerprint_lineage_mv TO error_fingerprint_lineage AS
+WITH
+          arrayFirstIndex(n -> n = 'exception', EventsName) AS _ei,
+          -- Only fill the old Unknown Error bucket. Event values (including
+          -- empty fields) and spans with StatusMessage keep every hash input.
+          _ei = 0 AND StatusMessage = '' AS _useAttrs,
+          if(
+            _ei > 0, EventsAttributes[_ei]['exception.type'],
+            if(_useAttrs, coalesce(nullIf(SpanAttributes['exception.type'], ''), SpanAttributes['error.type']), '')
+          ) AS _exType,
+          if(
+            _ei > 0, EventsAttributes[_ei]['exception.message'],
+            if(_useAttrs, coalesce(nullIf(SpanAttributes['exception.message'], ''), SpanAttributes['error.message']), StatusMessage)
+          ) AS _exMsg,
+          if(
+            _ei > 0, EventsAttributes[_ei]['exception.stacktrace'],
+            if(_useAttrs, SpanAttributes['exception.stacktrace'], '')
+          ) AS _exStack,
+          if(_useAttrs, _exMsg, StatusMessage) AS _msgText,
+          -- A user key replaces type, frames, message and salt in the hash: the
+          -- exception event's value first, then the span's. Trimmed and capped.
+          substringUTF8(
+            replaceRegexpAll(coalesce(nullIf(if(_ei > 0, EventsAttributes[_ei]['maple.fingerprint'], ''), ''), SpanAttributes['maple.fingerprint']), '^[ \\t\\n\\r]+|[ \\t\\n\\r]+$', ''),
+            1, 200
+          ) AS _customFp,
+          -- JSON detection for the message signature below.
+          isValidJSON(_msgText) AS _isJson,
+          _isJson AND JSONType(_msgText) = 'Object' AS _isJsonObj,
+          -- General, KEY-NAME-AGNOSTIC canonical signature: iterate ALL top-level
+          -- keys, redact volatile tokens (long hex / numbers) in each raw value, then
+          -- sort by "key=value" so key order & whitespace don't matter. No assumption
+          -- about which keys exist — works for any producer's JSON shape. (Nested
+          -- objects are hashed as their raw substring; only top-level is canonicalized.)
+          arrayStringConcat(
+            arraySort(
+              arrayMap(
+                kv -> concat(kv.1, '=', if(
+                  kv.1 = 'type',
+                  replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(kv.2, '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '[0-9a-fA-F-]{6,}|[0-9]+', '#'),
+                  replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(kv.2, '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '"[^" ]*/[^" ]*"', '"#"'), '[0-9a-fA-F-]{6,}|[0-9]+', '#')
+                )),
+                JSONExtractKeysAndValuesRaw(_msgText)
+              )
+            ),
+            '|'
+          ) AS _jsonSig,
+          -- The message signature is folded in ALWAYS, not only when there are no
+          -- frames. Bundled runtimes minify every module into one file, so the top
+          -- three frames of a Worker error are `toDatabaseError (worker.js)` for
+          -- every failing query alike: on frames alone, 25 distinct DatabaseError
+          -- bugs (316k occurrences) collapse into a single issue. The signature
+          -- restores that discrimination, and it cannot reinflate cardinality the
+          -- way a raw prefix would because everything variable is redacted first:
+          -- emails, URL origins, home directories, query strings, quoted values,
+          -- then ids and every digit run. See ERROR_MSG_REDACTIONS for the order,
+          -- what is deliberately kept, and the one residual it cannot reach.
+          multiIf(
+            _isJsonObj, _jsonSig,
+            substringUTF8(
+              replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(substringUTF8(_msgText, 1, 1000), '\\x1b\\[[0-9;]*m', ''), '^((\\[Error\\]|[\\s\\S]*?DB::Exception:)[\\s\\S]*?)( [Ii]n scope | [Ww]hile processing )[\\s\\S]*', '\\1'), 'RouteNotFound \\(([A-Z]+) [^ \\t\\r\\n]*\\)?', 'RouteNotFound (\\1 PATH)'), '^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) /[^ \\t\\r\\n]* not found([\\r\\n]|$)', '\\1 PATH not found\\2'), '\\bCannot (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) /[^ \\t\\r\\n]*', 'Cannot \\1 PATH'), '\\bRoute (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS):/[^ \\t\\r\\n]* not found', 'Route \\1:PATH not found'), 'No route found for "([A-Z]+) [^"\\r\\n]*"', 'No route found for "\\1 PATH"'), '(^|[ \\t\\r\\n\'"(`=])~/[^ \'"`:,)]*', '\\1PATH'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '\\b[a-z]{2,8}_[a-z]*[A-Z0-9][A-Za-z0-9]{8,}\\b', 'ID'), '\\b[0-9A-HJKMNP-TV-Z]{26}\\b', 'ID'), '\\b(HTTP|[Ss]tatus_?[Cc]ode|[Ss]tatus|returned|code|failed|failed with)(:? ?|=)([1-4][0-9][0-9]|500)\\b', '\\1\\2§\\3'), '\\b(HTTP|[Ss]tatus_?[Cc]ode|[Ss]tatus|returned|code|failed|failed with)(:? ?|=)5(0[1-9]|[1-9][0-9])\\b', '\\1\\2§5xx'), '(^|[^§0-9A-Za-z_.])([1-4][0-9][0-9]|500) (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) ', '\\1§\\2 \\3 '), '(^|[^§0-9A-Za-z_.])5(0[1-9]|[1-9][0-9]) (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) ', '\\1§5xx \\3 '), '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/[^/? \\t\\r\\n\'"`:,)]*[~@%$][^/? \\t\\r\\n\'"`:,)]*', '/#'), '\'[^\' ]*([.][.][.]|[*]{3,})[^\' ]*\'', '\'#\''), '"[^" ]*([.][.][.]|[*]{3,})[^" ]*"', '"#"'), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '\'[^\' ]*/[^\' ]*\'|\'[^\' ]{25,}\'', '\'#\''), '"[^" ]*/[^" ]*"|"[^" ]{25,}"', '"#"'), '`[^` ]*/[^` ]*`|`[^` ]{25,}`', '`#`'), '(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{20,})', '\\1⟦\\2⟧'), '⟦([^⟧0-9]*)⟧', '\\1'), '⟦([^⟧A-Z]*)⟧', '\\1'), '⟦([^⟧a-z]*)⟧', '\\1'), '⟦[^⟧]*⟧', '#'), '(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{10,})', '\\1⟦\\2⟧'), '⟦([^⟧]*[_-][^⟧]*)⟧', '\\1'), '⟦(0[xX][0-9a-fA-F]*)⟧', '\\1'), '⟦([^⟧]*[a-z][^⟧]*[A-Z][^⟧]*)⟧', '\\1'), '⟦([^⟧]*[A-Z][^⟧]*[a-z][^⟧]*)⟧', '\\1'), '⟦[^⟧]*[0-9][A-Za-z]+[0-9]+[A-Za-z]+[0-9][^⟧]*⟧', '#'), '⟦([^⟧]*)⟧', '\\1'), '(§[1-4][0-9][0-9]|§500|§5xx)|[0-9a-fA-F-]{6,}|[0-9]+', '\\1#'), '§([1-4][0-9][0-9]|500|5xx)#', '\\1'),
+              1, 120
+            )
+          ) AS _msgSig,
+          -- Frame lines are matched by SHAPE, not by "contains :NUMBER". The old
+          -- rule accepted any line with a colon-digit, which let non-frame lines
+          -- in: Drizzle's `params: <row values>` line, and the `Type: message`
+          -- header (`Code: 62`, `position 1628`, embedded timestamps). Row values
+          -- and message text then entered the hash and split one bug into
+          -- thousands of issues — 23,035 fingerprints for six real
+          -- AnomalyPersistenceError call sites, 15,051 for thirteen DatabaseError
+          -- ones.
+          --
+          -- The pattern is rendered from FRAME_LINE_PATTERN in fingerprint.ts,
+          -- as is every redaction below. They used to be hand-copied here, which
+          -- let the reference implementation the tests exercise drift away from
+          -- the SQL that actually runs, silently.
+          arrayFilter(
+            line -> match(line, '^[ \\t]*at |^[ \\t]*File "|^[ \\t]+from [^ ]+:[0-9]+|^[^ \\t@{"\\[]+@[^ \\t]*:[0-9]+|^[ \\t]*[^ \\t@{"\\[]*@([a-z][a-z0-9+.-]*:)?/[^ \\t]*:[0-9]+|^[ \\t]+[^ \\t]+\\.(go|rs):[0-9]+|^[0-9]+ +\\S.* +0x[0-9a-fA-F]+')
+              AND position(line, '(definition)') = 0
+              AND NOT match(line, '^[ \\t]*at \\[')
+              AND NOT match(line, '^[ \\t]*at ([^(:]|:[^0-9])*:?$')
+              AND NOT match(line, '^[ \\t]*at ([^(]* \\()?(<anonymous>\\)?$|native(:|\\)|$)|node:|ext:)'),
+            splitByChar('\n', _exStack)
+          ) AS _frameLines,
+          -- Redact every volatile token a frame line can carry: the URL origin
+          -- (so preview hosts share one fingerprint), Vite's 8-char bundle
+          -- content hash (so a deploy does not re-split every triaged browser and
+          -- Worker issue), then line numbers, hex pointers and long id runs. See
+          -- FRAME_REDACTIONS for the order and the reasoning.
+          arrayMap(
+            line -> replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(line, '@v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*', '@#'), '\\(index [0-9]+\\)', '(index #)'), 'file:///bundle/', ''), 'https?://[^/ )]+', ''), '(^|[ \\t("@])(file://)?([/.][^ \\t()"]*)?/(node_modules|site-packages|dist-packages|gems|pkg/mod)/', '\\1\\4/'), '([/-])v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*/', '\\1#/'), '(/python)[0-9]+\\.[0-9]+/', '\\1#/'), '(/\\$bunfs|[A-Z]:/~BUN)/root/', ''), '(\\$\\$Lambda|\\$Proxy|jdk\\.proxy|Generated[A-Za-z]*Accessor)\\$?[0-9]+', '\\1'), '(\\$(HibernateProxy|ByteBuddy|MockitoMock))\\$[A-Za-z0-9]+', '\\1'), '(-[A-Za-z0-9_-]{8})+\\.js', '.js'), '(-[A-Za-z0-9_-]{8})+\\.css', '.css'), '(/_astro/[^/ ).]+)\\.[A-Za-z0-9_-]{8}\\.js', '\\1.js'), ':[0-9]+|line [0-9]+|0x[0-9a-fA-F]+|[0-9a-fA-F]{8,}|[0-9]{6,}', ''),
+            arraySlice(
+              -- Python prints the outermost frame first: read it from the raise site.
+              if(match(_frameLines[1], '^[ \\t]*File "'), arrayReverse(_frameLines), _frameLines),
+              1, 10
+            )
+          ) AS _normFrames,
+          -- A repeat (two anonymous closures in one bundle, or recursion) collapses
+          -- so it does not use up the frames the hash keeps.
+          arrayFilter((frame, i) -> i = 1 OR frame != _normFrames[i - 1], _normFrames, arrayEnumerate(_normFrames)) AS _distinctFrames,
+          -- The application's own frames: a dependency's or a runtime's frames vary with
+          -- its internals and version. A stack with none keeps every frame.
+          arrayFilter(frame -> NOT match(frame, '(^|[ \\t("@/])(node_modules|site-packages|dist-packages|gems|pkg/mod)/|/python#/|/ruby/#/|/usr/local/go/src/|/rustc/|\\.cargo/registry/|^[ \\t]*at (java|javax|jdk|sun|kotlin|kotlinx|scala)\\.'), _distinctFrames) AS _appFrames,
+          -- A namespaced type plus its message names one failure: keep only the
+          -- throw site. With no message the frames are all that is left; keep 3.
+          if(position(_exType, '/') > 0 AND _msgSig != '', 1, 3) AS _maxFrames,
+          arraySlice(if(length(_appFrames) > 0, _appFrames, _distinctFrames), 1, _maxFrames) AS _topFrames,
+          if(length(_topFrames) > 0, _topFrames[1], '') AS _topFrame,
+          arrayStringConcat(_topFrames, '\n') AS _fpFrames,
+          -- The previous version's frames, for the issue evaluator's re-key while a bump settles.
+          arrayStringConcat(arraySlice(_distinctFrames, 1, _maxFrames), '\n') AS _prevFpFrames,
+          if(
+            _customFp != '',
+            cityHash64(OrgId, ServiceName, 'maple.fingerprint', _customFp),
+            cityHash64(OrgId, ServiceName, _exType, _fpFrames, _msgSig, 'fp4')
+          ) AS _hash,
+          if(
+            _customFp != '',
+            _hash,
+            cityHash64(OrgId, ServiceName, _exType, _prevFpFrames, _msgSig, 'fp3')
+          ) AS _prevHash,
+          -- Display-only, best-effort human label (decoupled from the fingerprint:
+          -- many labels may map to one hash). The broad key list here is a DISPLAY
+          -- heuristic only; the fingerprint above makes no key-name assumption.
+          -- Only string values: JSONExtractString renders a number or an object
+          -- as its JSON text, which titled `{"error":{"code":5}}` with the object.
+          multiIf(
+            JSONType(_msgText, 'title') = 'String' AND JSONExtractString(_msgText, 'title') != '', JSONExtractString(_msgText, 'title'),
+            JSONType(_msgText, 'message') = 'String' AND JSONExtractString(_msgText, 'message') != '', JSONExtractString(_msgText, 'message'),
+            JSONType(_msgText, 'error') = 'String' AND JSONExtractString(_msgText, 'error') != '', JSONExtractString(_msgText, 'error'),
+            JSONType(_msgText, '_tag') = 'String' AND JSONExtractString(_msgText, '_tag') != '', JSONExtractString(_msgText, '_tag'),
+            JSONType(_msgText, 'reason') = 'String' AND JSONExtractString(_msgText, 'reason') != '', JSONExtractString(_msgText, 'reason'),
+            JSONType(_msgText, 'name') = 'String' AND JSONExtractString(_msgText, 'name') != '', JSONExtractString(_msgText, 'name'),
+            JSONType(_msgText, 'type') = 'String' AND JSONExtractString(_msgText, 'type') != '', extract(JSONExtractString(_msgText, 'type'), '([^/]+)$'),
+            'JSON error'
+          ) AS _jsonLabel,
+          multiIf(
+            _msgText = '', 'Unknown Error',
+            position(_msgText, '{ readonly') = 1 OR position(_msgText, '└─') > 0,
+              if(
+                extract(_msgText, 'readonly (\\w+)') != '',
+                concat('Schema parse error: ', extract(_msgText, 'readonly (\\w+)')),
+                'Schema parse error'
+              ),
+            _isJsonObj OR position(_msgText, '[') = 1, _jsonLabel,
+            -- UTF8 variants throughout: a byte cut split a character and
+            -- left U+FFFD at the end of a non-ASCII title.
+            leftUTF8(_msgText, multiIf(
+              positionUTF8(_msgText, ': ')  > 3, toInt64(positionUTF8(_msgText, ': '))  - 1,
+              positionUTF8(_msgText, ' (')  > 3, toInt64(positionUTF8(_msgText, ' (')) - 1,
+              positionUTF8(_msgText, '\n') > 3, toInt64(positionUTF8(_msgText, '\n')) - 1,
+              150
+            ))
+          ) AS _statusLabel,
+          if(_exType != '', _exType, _statusLabel) AS _errorLabel,
+          -- Both semconv spellings; the current key wins when both are present.
+          toUInt16OrZero(
+            if(
+              SpanAttributes['http.response.status_code'] != '',
+              SpanAttributes['http.response.status_code'],
+              SpanAttributes['http.status_code']
+            )
+          ) AS _httpStatus
+        SELECT
+          OrgId,
+          toStartOfMinute(toDateTime(Timestamp)) AS Minute,
+          _hash AS FingerprintHash,
+          _prevHash AS PreviousFingerprintHash
+        FROM traces
+        WHERE StatusCode = 'Error'
+          -- Client-side runtimes (notably the native Cloudflare Workers
+          -- observability) mark ANY non-2xx fetch span as Error, so 404s from bot
+          -- traffic arrived here as unlabelled "Unknown Error" issues. Drop a
+          -- span only when all hold: 4xx, no exception event, no exception.type
+          -- attribute, and no error.type beyond the status code itself (HTTP
+          -- semconv sets error.type to the bare status on a non-2xx response,
+          -- which carries no exception). 5xx and anything carrying a real
+          -- exception still count, and SpanKind is deliberately not consulted —
+          -- these are Client spans.
+          AND NOT (
+            _httpStatus >= 400 AND _httpStatus < 500
+            AND _ei = 0
+            AND SpanAttributes['exception.type'] = ''
+            AND (SpanAttributes['error.type'] = '' OR SpanAttributes['error.type'] = toString(_httpStatus))
+          )
+          AND _hash != _prevHash;
-- === v48 ===
-- @@ 2,2
+-- projectRevision: c0407da6aaa23b9f321090549cfc03570fde86db7f7c114a7962f4e7c5725e66
+-- localSchemaVersion: 48
-- @@ 1137,0
+CREATE TABLE IF NOT EXISTS user_activity_hourly (
+    OrgId LowCardinality(String),
+    ServiceNamespace LowCardinality(String),
+    UserId String,
+    Hour DateTime,
+    ServiceName LowCardinality(String),
+    SpanCount SimpleAggregateFunction(sum, UInt64),
+    ErrorSpanCount SimpleAggregateFunction(sum, UInt64),
+    RequestCount SimpleAggregateFunction(sum, UInt64),
+    FailedRequestCount SimpleAggregateFunction(sum, UInt64),
+    TraceIds AggregateFunction(uniqIf, String, UInt8),
+    SessionIds AggregateFunction(uniqIf, String, UInt8),
+    RequestDurationQuantiles AggregateFunction(quantilesTDigestIf(0.5, 0.95), UInt64, UInt8),
+    TopRoutes AggregateFunction(approx_top_k(10), String),
+    LogCount SimpleAggregateFunction(sum, UInt64),
+    WarnLogCount SimpleAggregateFunction(sum, UInt64),
+    ErrorLogCount SimpleAggregateFunction(sum, UInt64),
+    FirstSeen SimpleAggregateFunction(min, DateTime),
+    LastSeen SimpleAggregateFunction(max, DateTime)
+)
+ENGINE = AggregatingMergeTree
+PARTITION BY toDate(Hour)
+ORDER BY (OrgId, ServiceNamespace, UserId, Hour, ServiceName)
+TTL toDate(Hour) + INTERVAL 90 DAY;
+
-- @@ 2802,0
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS user_activity_hourly_logs_mv TO user_activity_hourly AS
+SELECT
+          OrgId,
+          ResourceAttributes['service.namespace'] AS ServiceNamespace,
+          if(LogAttributes['user.id'] != '', LogAttributes['user.id'], LogAttributes['enduser.id']) AS UserId,
+          toStartOfHour(TimestampTime) AS Hour,
+          ServiceName,
+          toUInt64(0) AS SpanCount,
+          toUInt64(0) AS ErrorSpanCount,
+          toUInt64(0) AS RequestCount,
+          toUInt64(0) AS FailedRequestCount,
+          uniqIfState(TraceId, toUInt8(0)) AS TraceIds,
+          uniqIfState(LogAttributes['session.id'], LogAttributes['session.id'] != '') AS SessionIds,
+          quantilesTDigestIfState(0.5, 0.95)(toUInt64(0), toUInt8(0)) AS RequestDurationQuantiles,
+          approx_top_kState(10)('') AS TopRoutes,
+          count() AS LogCount,
+          countIf(SeverityNumber >= 13 AND SeverityNumber < 17) AS WarnLogCount,
+          countIf(SeverityNumber >= 17) AS ErrorLogCount,
+          min(TimestampTime) AS FirstSeen,
+          max(TimestampTime) AS LastSeen
+        FROM logs
+        WHERE if(LogAttributes['user.id'] != '', LogAttributes['user.id'], LogAttributes['enduser.id']) != ''
+        GROUP BY OrgId, ServiceNamespace, UserId, Hour, ServiceName;
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS user_activity_hourly_traces_mv TO user_activity_hourly AS
+SELECT
+          OrgId,
+          ResourceAttributes['service.namespace'] AS ServiceNamespace,
+          if(SpanAttributes['user.id'] != '', SpanAttributes['user.id'], SpanAttributes['enduser.id']) AS UserId,
+          toStartOfHour(toDateTime(Timestamp)) AS Hour,
+          ServiceName,
+          count() AS SpanCount,
+          countIf(StatusCode = 'Error') AS ErrorSpanCount,
+          countIf(IsEntryPoint = 1) AS RequestCount,
+          countIf(IsEntryPoint = 1 AND StatusCode = 'Error') AS FailedRequestCount,
+          uniqIfState(TraceId, TraceId != '') AS TraceIds,
+          uniqIfState(SpanAttributes['session.id'], SpanAttributes['session.id'] != '') AS SessionIds,
+          quantilesTDigestIfState(0.5, 0.95)(Duration, IsEntryPoint = 1) AS RequestDurationQuantiles,
+          approx_top_kState(10)(if(IsEntryPoint = 1, if(((SpanName LIKE 'http.server %' OR SpanName IN ('GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS')) AND (SpanAttributes['http.route'] != '' OR SpanAttributes['url.path'] != '')), concat(if(SpanName LIKE 'http.server %', replaceOne(SpanName, 'http.server ', ''), SpanName), ' ', if(SpanAttributes['http.route'] != '', SpanAttributes['http.route'], SpanAttributes['url.path'])), SpanName), '')) AS TopRoutes,
+          toUInt64(0) AS LogCount,
+          toUInt64(0) AS WarnLogCount,
+          toUInt64(0) AS ErrorLogCount,
+          min(toDateTime(Timestamp)) AS FirstSeen,
+          max(toDateTime(Timestamp)) AS LastSeen
+        FROM traces
+        WHERE if(SpanAttributes['user.id'] != '', SpanAttributes['user.id'], SpanAttributes['enduser.id']) != ''
+        GROUP BY OrgId, ServiceNamespace, UserId, Hour, ServiceName;
-- === v49 ===
-- @@ 2,2
+-- projectRevision: 9c5973f73f5baaa71b09ac72a2d7f928587c3a5ac5e393385e7a1403454dd31b
+-- localSchemaVersion: 49
-- @@ 207,1
+    ServiceVersion LowCardinality(String),
+    UserId String DEFAULT ''
-- @@ 230,1
+    ServiceVersion LowCardinality(String),
+    UserId String DEFAULT '',
+    INDEX idx_user_id UserId TYPE bloom_filter GRANULARITY 4
-- @@ 1442,1
+          ResourceAttributes['service.version'] AS ServiceVersion,
+          if(SpanAttributes['user.id'] != '', SpanAttributes['user.id'], SpanAttributes['enduser.id']) AS UserId
-- @@ 1640,1
+          ResourceAttributes['service.version'] AS ServiceVersion,
+          if(SpanAttributes['user.id'] != '', SpanAttributes['user.id'], SpanAttributes['enduser.id']) AS UserId
-- === v50 ===
-- @@ 2,1
+-- projectRevision: 98e3aa0756a3bd1fee72f2adc1abf24df132d948a76d343c1d43d8b835a46fa1
-- @@ 1158,1
+    LastSeen SimpleAggregateFunction(max, DateTime),
+    ClassifiedRequestCount SimpleAggregateFunction(sum, UInt64) DEFAULT 0,
+    WebRequestCount SimpleAggregateFunction(sum, UInt64) DEFAULT 0,
+    MobileRequestCount SimpleAggregateFunction(sum, UInt64) DEFAULT 0
-- @@ 2852,1
+          max(TimestampTime) AS LastSeen,
+          toUInt64(0) AS ClassifiedRequestCount,
+          toUInt64(0) AS WebRequestCount,
+          toUInt64(0) AS MobileRequestCount
-- @@ 2876,1
+          max(toDateTime(Timestamp)) AS LastSeen,
+          countIf(IsEntryPoint = 1) AS ClassifiedRequestCount,
+          countIf(IsEntryPoint = 1 AND (ResourceAttributes['maple.sdk.type'] IN ('browser', 'client') OR if(SpanAttributes['user_agent.original'] != '', SpanAttributes['user_agent.original'], SpanAttributes['http.user_agent']) LIKE 'Mozilla/%')) AS WebRequestCount,
+          countIf(IsEntryPoint = 1 AND (NOT (ResourceAttributes['maple.sdk.type'] IN ('browser', 'client') OR if(SpanAttributes['user_agent.original'] != '', SpanAttributes['user_agent.original'], SpanAttributes['http.user_agent']) LIKE 'Mozilla/%') AND (ResourceAttributes['telemetry.sdk.language'] IN ('swift', 'kotlin') OR ResourceAttributes['os.name'] IN ('iOS', 'iPadOS', 'Android') OR match(if(SpanAttributes['user_agent.original'] != '', SpanAttributes['user_agent.original'], SpanAttributes['http.user_agent']), '^(Dalvik|okhttp)/| CFNetwork/')))) AS MobileRequestCount
-- === v51 ===
-- @@ 2,2
+-- projectRevision: 2b7126b41d1bab3c0f728acdf90d1eff82b7e47a17f9d9d6ddf8cb90e51173c8
+-- localSchemaVersion: 51
-- @@ 785,1
+    ApdexToleratingCount SimpleAggregateFunction(sum, UInt64),
+    EstimatedLadderSpanCount SimpleAggregateFunction(sum, Float64) DEFAULT 0,
+    EstimatedUnder50Ms SimpleAggregateFunction(sum, Float64) DEFAULT 0,
+    EstimatedUnder100Ms SimpleAggregateFunction(sum, Float64) DEFAULT 0,
+    EstimatedUnder250Ms SimpleAggregateFunction(sum, Float64) DEFAULT 0,
+    EstimatedUnder500Ms SimpleAggregateFunction(sum, Float64) DEFAULT 0,
+    EstimatedUnder1000Ms SimpleAggregateFunction(sum, Float64) DEFAULT 0,
+    EstimatedUnder2500Ms SimpleAggregateFunction(sum, Float64) DEFAULT 0,
+    EstimatedUnder5000Ms SimpleAggregateFunction(sum, Float64) DEFAULT 0,
+    EstimatedUnder10000Ms SimpleAggregateFunction(sum, Float64) DEFAULT 0
-- @@ 807,1
+    ApdexToleratingCount SimpleAggregateFunction(sum, UInt64),
+    EstimatedLadderSpanCount SimpleAggregateFunction(sum, Float64) DEFAULT 0,
+    EstimatedUnder50Ms SimpleAggregateFunction(sum, Float64) DEFAULT 0,
+    EstimatedUnder100Ms SimpleAggregateFunction(sum, Float64) DEFAULT 0,
+    EstimatedUnder250Ms SimpleAggregateFunction(sum, Float64) DEFAULT 0,
+    EstimatedUnder500Ms SimpleAggregateFunction(sum, Float64) DEFAULT 0,
+    EstimatedUnder1000Ms SimpleAggregateFunction(sum, Float64) DEFAULT 0,
+    EstimatedUnder2500Ms SimpleAggregateFunction(sum, Float64) DEFAULT 0,
+    EstimatedUnder5000Ms SimpleAggregateFunction(sum, Float64) DEFAULT 0,
+    EstimatedUnder10000Ms SimpleAggregateFunction(sum, Float64) DEFAULT 0
-- @@ 2379,1
+          countIf(StatusCode != 'Error' AND Duration >= 500000000 AND Duration < 2000000000) AS ApdexToleratingCount,
+          sum(SampleRate) AS EstimatedLadderSpanCount,
+          sumIf(SampleRate, Duration < 50000000) AS EstimatedUnder50Ms,
+          sumIf(SampleRate, Duration < 100000000) AS EstimatedUnder100Ms,
+          sumIf(SampleRate, Duration < 250000000) AS EstimatedUnder250Ms,
+          sumIf(SampleRate, Duration < 500000000) AS EstimatedUnder500Ms,
+          sumIf(SampleRate, Duration < 1000000000) AS EstimatedUnder1000Ms,
+          sumIf(SampleRate, Duration < 2500000000) AS EstimatedUnder2500Ms,
+          sumIf(SampleRate, Duration < 5000000000) AS EstimatedUnder5000Ms,
+          sumIf(SampleRate, Duration < 10000000000) AS EstimatedUnder10000Ms
-- @@ 2400,1
+          countIf(StatusCode != 'Error' AND Duration >= 500000000 AND Duration < 2000000000) AS ApdexToleratingCount,
+          sum(SampleRate) AS EstimatedLadderSpanCount,
+          sumIf(SampleRate, Duration < 50000000) AS EstimatedUnder50Ms,
+          sumIf(SampleRate, Duration < 100000000) AS EstimatedUnder100Ms,
+          sumIf(SampleRate, Duration < 250000000) AS EstimatedUnder250Ms,
+          sumIf(SampleRate, Duration < 500000000) AS EstimatedUnder500Ms,
+          sumIf(SampleRate, Duration < 1000000000) AS EstimatedUnder1000Ms,
+          sumIf(SampleRate, Duration < 2500000000) AS EstimatedUnder2500Ms,
+          sumIf(SampleRate, Duration < 5000000000) AS EstimatedUnder5000Ms,
+          sumIf(SampleRate, Duration < 10000000000) AS EstimatedUnder10000Ms
-- === v52 ===
-- @@ 2,1
+-- projectRevision: b1b24907395fdd64667052f139780bdeaa9a28a8c9d0f015c30eb4773c03d963
-- @@ 524,0
+
+CREATE TABLE IF NOT EXISTS search_console_daily (
+    OrgId LowCardinality(String),
+    SiteUrl LowCardinality(String),
+    Grain LowCardinality(String),
+    SearchType LowCardinality(String),
+    Date DateTime,
+    Page String,
+    Query String,
+    Country LowCardinality(String),
+    Device LowCardinality(String),
+    Clicks UInt64,
+    Impressions UInt64,
+    PositionSum Float64,
+    IngestedAt DateTime64(3)
+)
+ENGINE = ReplacingMergeTree
+PARTITION BY toYYYYMM(Date)
+ORDER BY (OrgId, SiteUrl, Grain, SearchType, Date, Page, Query, Country, Device)
+TTL toDate(Date) + INTERVAL 520 DAY;
-- === v53 ===
-- @@ 2,2
+-- projectRevision: c73a7a28c1ea175b6e223f2b81e77408db2f8366ce396a3bbd37c05a5a809c9e
+-- localSchemaVersion: 52
-- @@ 1327,1
+          -- exception event's value unless blank after trimming, then the span's.
+          -- Trimmed and capped.
-- @@ 1329,1
+            replaceRegexpAll(coalesce(nullIf(replaceRegexpAll(if(_ei > 0, EventsAttributes[_ei]['maple.fingerprint'], ''), '^[ \\t\\n\\r]+|[ \\t\\n\\r]+$', ''), ''), SpanAttributes['maple.fingerprint']), '^[ \\t\\n\\r]+|[ \\t\\n\\r]+$', ''),
-- @@ 1526,1
+          -- exception event's value unless blank after trimming, then the span's.
+          -- Trimmed and capped.
-- @@ 1528,1
+            replaceRegexpAll(coalesce(nullIf(replaceRegexpAll(if(_ei > 0, EventsAttributes[_ei]['maple.fingerprint'], ''), '^[ \\t\\n\\r]+|[ \\t\\n\\r]+$', ''), ''), SpanAttributes['maple.fingerprint']), '^[ \\t\\n\\r]+|[ \\t\\n\\r]+$', ''),
-- @@ 1725,1
+          -- exception event's value unless blank after trimming, then the span's.
+          -- Trimmed and capped.
-- @@ 1727,1
+            replaceRegexpAll(coalesce(nullIf(replaceRegexpAll(if(_ei > 0, EventsAttributes[_ei]['maple.fingerprint'], ''), '^[ \\t\\n\\r]+|[ \\t\\n\\r]+$', ''), ''), SpanAttributes['maple.fingerprint']), '^[ \\t\\n\\r]+|[ \\t\\n\\r]+$', ''),
-- === v54 ===
-- @@ 2,2
+-- projectRevision: 00fde67a158a11751bdd1be47f90081a8427ae8bb182655d37bb2ad999945d5e
-- @@ 2134,1
+          arrayElement(['ZGrab', 'Masscan', 'Nuclei', 'sqlmap', 'Nikto', 'Nmap', 'Gobuster', 'DirBuster', 'ffuf', 'WPScan', 'WhatWeb', 'Acunetix', 'Nessus', 'Censys', 'Palo Alto Expanse', 'LeakIX', 'LeakIX', 'Modat', 'Driftnet', 'ARTEX', 'norma agent SDK'], multiSearchFirstIndexCaseInsensitive(coalesce(nullIf(SpanAttributes['user_agent.original'], ''), nullIf(SpanAttributes['http.user_agent'], ''), ''), ['zgrab', 'masscan', 'nuclei', 'sqlmap', 'nikto', 'nmap', 'gobuster', 'dirbuster', 'fuzz faster u fool', 'wpscan', 'whatweb', 'acunetix', 'nessus', 'censysinspect', 'palo alto networks', 'l9explore', 'l9tcpid', 'modatscanner', 'internetmeasurement', 'artex-enrich', 'norma/'])) AS Scanner,
-- @@ 2142,1
+          AND (multiSearchFirstIndexCaseInsensitive(concat(' ', leftUTF8(coalesce(nullIf(SpanAttributes['url.path'], ''), nullIf(replaceRegexpOne(SpanAttributes['http.target'], '[?#].*$', ''), ''), nullIf(path(SpanAttributes['url.full']), ''), nullIf(path(SpanAttributes['http.url']), ''), ''), 512), ' ', leftUTF8(coalesce(nullIf(SpanAttributes['url.query'], ''), nullIf(extract(SpanAttributes['http.target'], '\\?(.*)'), ''), ''), 1024)), ['/.env', '/.aws/', '/.ssh/', '/id_rsa', '/.npmrc', '/.htpasswd', '/.docker/config.json', '/.vscode/sftp.json', '/.s3cfg', '/wp-config.php', '/.git/', '/.svn/', '/.hg/', '/.ds_store', ' /actuator/env', ' /actuator/heapdump', ' /actuator/configprops', ' /actuator/gateway', ' /server-status', ' /server-info', 'phpinfo', '/info.php', ' /_profiler', ' /debug/pprof', ' /telescope/requests', '../', '..%2f', '%2e%2e', '..%5c', '%252e%252e', '/etc/passwd', '/proc/self/environ', 'win.ini', '/phpmyadmin', '/pma/', '/adminer', '/vendor/phpunit', 'eval-stdin.php', '/boaform', '/hnap1', '/goform/', '/cgi-bin/luci']) > 0 OR multiSearchFirstIndexCaseInsensitive(concat(' ', leftUTF8(coalesce(nullIf(SpanAttributes['url.path'], ''), nullIf(replaceRegexpOne(SpanAttributes['http.target'], '[?#].*$', ''), ''), nullIf(path(SpanAttributes['url.full']), ''), nullIf(path(SpanAttributes['http.url']), ''), ''), 512), ' ', leftUTF8(coalesce(nullIf(SpanAttributes['url.query'], ''), nullIf(extract(SpanAttributes['http.target'], '\\?(.*)'), ''), ''), 1024)), ['/wp-admin', '/wp-login.php', '/xmlrpc.php', '/wp-includes/', '/wp-content/plugins/']) > 0 OR multiSearchFirstIndexCaseInsensitive(coalesce(nullIf(SpanAttributes['user_agent.original'], ''), nullIf(SpanAttributes['http.user_agent'], ''), ''), ['zgrab', 'masscan', 'nuclei', 'sqlmap', 'nikto', 'nmap', 'gobuster', 'dirbuster', 'fuzz faster u fool', 'wpscan', 'whatweb', 'acunetix', 'nessus', 'censysinspect', 'palo alto networks', 'l9explore', 'l9tcpid', 'modatscanner', 'internetmeasurement', 'artex-enrich', 'norma/']) > 0)
-- === v55 ===
-- @@ 2,1
+-- projectRevision: 266cb624c1996b27cb3d435f5feb3e57ec70c6fdf5f9ecfd1f291b6425b3a692
-- @@ 189,0
+
+CREATE TABLE IF NOT EXISTS cost_daily (
+    OrgId LowCardinality(String),
+    SourceId LowCardinality(String),
+    Provider LowCardinality(String),
+    AccountId LowCardinality(String),
+    Date DateTime,
+    CloudService LowCardinality(String),
+    ServiceCategory LowCardinality(String),
+    UsageType LowCardinality(String),
+    Region LowCardinality(String),
+    ResourceId String,
+    ResourceType LowCardinality(String),
+    ServiceName LowCardinality(String),
+    ChargeCategory LowCardinality(String),
+    Basis LowCardinality(String),
+    Currency LowCardinality(String),
+    BilledCost Float64,
+    EffectiveCost Float64,
+    ListCost Float64,
+    ConsumedQuantity Float64,
+    ConsumedUnit LowCardinality(String),
+    Tags Map(LowCardinality(String), String),
+    Estimated UInt8,
+    IngestedAt DateTime64(3)
+)
+ENGINE = ReplacingMergeTree
+PARTITION BY toYYYYMM(Date)
+ORDER BY (OrgId, SourceId, Date, CloudService, UsageType, Region, ResourceId, ChargeCategory, AccountId, ServiceName, Currency)
+TTL toDate(Date) + INTERVAL 760 DAY;
-- === v56 ===
-- @@ 2,1
+-- projectRevision: 5059e1601b59566f096b277902cfa023b21cbd0b62e1d9e53a7bb05cc92473f7
-- @@ 138,0
+
+CREATE TABLE IF NOT EXISTS audit_trail_events (
+    OrgId LowCardinality(String),
+    Id String,
+    OccurredAt DateTime64(3),
+    IngestedAt DateTime64(3),
+    Provider LowCardinality(String),
+    Account String,
+    ProviderEventId String,
+    ActorType LowCardinality(String),
+    ActorId String,
+    ActorName String,
+    ActorEmail String,
+    Action LowCardinality(String),
+    Category LowCardinality(String),
+    Outcome LowCardinality(String),
+    OutcomeReason String,
+    TargetType LowCardinality(String),
+    TargetId String,
+    TargetName String,
+    OriginIp String,
+    OriginCountry LowCardinality(String),
+    UserAgent String,
+    Raw String,
+    Version UInt64,
+    INDEX idx_ingested_at IngestedAt TYPE minmax GRANULARITY 1
+)
+ENGINE = ReplacingMergeTree
+PARTITION BY toYYYYMM(OccurredAt)
+ORDER BY (OrgId, OccurredAt, Id)
+TTL toDate(OccurredAt) + INTERVAL 400 DAY;
-- === v57 ===
-- @@ 2,1
+-- projectRevision: c3b18871b9549cbe24a7ae04c4cbee03038e6801933e7c3508f83a61e7f49763
-- @@ 1259,1
+    MobileRequestCount SimpleAggregateFunction(sum, UInt64) DEFAULT 0,
+    UserName AggregateFunction(argMaxIf, String, UInt32, UInt8),
+    UserEmail AggregateFunction(argMaxIf, String, UInt32, UInt8),
+    UserNameAt SimpleAggregateFunction(max, UInt32) DEFAULT 0,
+    UserEmailAt SimpleAggregateFunction(max, UInt32) DEFAULT 0
-- @@ 2977,1
+          toUInt64(0) AS MobileRequestCount,
+          argMaxIfState(LogAttributes['user.name'], toUInt32(toUnixTimestamp(TimestampTime)), LogAttributes['user.name'] != '') AS UserName,
+          argMaxIfState(LogAttributes['user.email'], toUInt32(toUnixTimestamp(TimestampTime)), LogAttributes['user.email'] != '') AS UserEmail,
+          maxIf(toUInt32(toUnixTimestamp(TimestampTime)), LogAttributes['user.name'] != '') AS UserNameAt,
+          maxIf(toUInt32(toUnixTimestamp(TimestampTime)), LogAttributes['user.email'] != '') AS UserEmailAt
-- @@ 3004,1
+          countIf(IsEntryPoint = 1 AND (NOT (ResourceAttributes['maple.sdk.type'] IN ('browser', 'client') OR if(SpanAttributes['user_agent.original'] != '', SpanAttributes['user_agent.original'], SpanAttributes['http.user_agent']) LIKE 'Mozilla/%') AND (ResourceAttributes['telemetry.sdk.language'] IN ('swift', 'kotlin') OR ResourceAttributes['os.name'] IN ('iOS', 'iPadOS', 'Android') OR match(if(SpanAttributes['user_agent.original'] != '', SpanAttributes['user_agent.original'], SpanAttributes['http.user_agent']), '^(Dalvik|okhttp)/| CFNetwork/')))) AS MobileRequestCount,
+          argMaxIfState(SpanAttributes['user.name'], toUInt32(toUnixTimestamp(Timestamp)), SpanAttributes['user.name'] != '') AS UserName,
+          argMaxIfState(SpanAttributes['user.email'], toUInt32(toUnixTimestamp(Timestamp)), SpanAttributes['user.email'] != '') AS UserEmail,
+          maxIf(toUInt32(toUnixTimestamp(Timestamp)), SpanAttributes['user.name'] != '') AS UserNameAt,
+          maxIf(toUInt32(toUnixTimestamp(Timestamp)), SpanAttributes['user.email'] != '') AS UserEmailAt
-- === v58 ===
-- @@ 2,1
+-- projectRevision: 26b9b5c4121291e69d55e7c6e61ec6ac3530e8be062a962737584a9af17d3874
-- @@ 170,0
+CREATE TABLE IF NOT EXISTS aws_metrics_hourly (
+    OrgId LowCardinality(String),
+    MetricType LowCardinality(String),
+    MetricName LowCardinality(String),
+    Hour DateTime,
+    ServiceName LowCardinality(String),
+    Attributes Map(LowCardinality(String), String),
+    CloudRegion LowCardinality(String),
+    CloudAccountId LowCardinality(String),
+    Total SimpleAggregateFunction(sum, Float64),
+    Samples SimpleAggregateFunction(sum, UInt64),
+    Peak SimpleAggregateFunction(max, Float64),
+    LastSeen SimpleAggregateFunction(max, DateTime)
+)
+ENGINE = AggregatingMergeTree
+PARTITION BY toDate(Hour)
+ORDER BY (OrgId, MetricType, MetricName, Hour, ServiceName, Attributes, CloudRegion, CloudAccountId)
+TTL toDate(Hour) + INTERVAL 90 DAY;
+
-- @@ 1319,0
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS aws_metrics_hourly_gauge_mv TO aws_metrics_hourly AS
+SELECT
+          OrgId,
+          'gauge' AS MetricType,
+          MetricName,
+          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
+          ServiceName,
+          Attributes,
+          ResourceAttributes['cloud.region'] AS CloudRegion,
+          ResourceAttributes['cloud.account.id'] AS CloudAccountId,
+          sum(Value) AS Total,
+          count() AS Samples,
+          max(Value) AS Peak,
+          max(toDateTime(TimeUnix)) AS LastSeen
+        FROM metrics_gauge
+        WHERE startsWith(MetricName, 'aws.')
+        GROUP BY OrgId, MetricType, MetricName, Hour, ServiceName, Attributes, CloudRegion, CloudAccountId;
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS aws_metrics_hourly_sum_mv TO aws_metrics_hourly AS
+SELECT
+          OrgId,
+          'sum' AS MetricType,
+          MetricName,
+          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
+          ServiceName,
+          Attributes,
+          ResourceAttributes['cloud.region'] AS CloudRegion,
+          ResourceAttributes['cloud.account.id'] AS CloudAccountId,
+          sum(Value) AS Total,
+          count() AS Samples,
+          max(Value) AS Peak,
+          max(toDateTime(TimeUnix)) AS LastSeen
+        FROM metrics_sum
+        WHERE startsWith(MetricName, 'aws.')
+        GROUP BY OrgId, MetricType, MetricName, Hour, ServiceName, Attributes, CloudRegion, CloudAccountId;
-- === v59 ===
-- @@ 2,1
+-- projectRevision: 4a524118c4076a53c7dde36f6252c55ba6e527ceba622866fc29b63abdc1d162
-- @@ 585,0
+
+CREATE TABLE IF NOT EXISTS profiles (
+    OrgId LowCardinality(String),
+    Timestamp DateTime64(9),
+    ServiceName LowCardinality(String),
+    ServiceVersion LowCardinality(String) DEFAULT '',
+    Environment LowCardinality(String) DEFAULT '',
+    ServiceInstanceId String DEFAULT '',
+    ResourceAttributes Map(LowCardinality(String), String),
+    ProfileId String DEFAULT '',
+    SampleType LowCardinality(String),
+    SampleUnit LowCardinality(String),
+    Value Int64,
+    Samples UInt64 DEFAULT 0,
+    DurationNano UInt64 DEFAULT 0,
+    Frames Array(LowCardinality(String)),
+    FrameFiles Array(LowCardinality(String)),
+    FrameLines Array(Int32),
+    TraceId String DEFAULT '',
+    SpanId String DEFAULT '',
+    SampleAttributes Map(LowCardinality(String), String),
+    StackHash UInt64 DEFAULT cityHash64(Frames, FrameFiles, FrameLines),
+    INDEX idx_span_id SpanId TYPE bloom_filter(0.01) GRANULARITY 1,
+    INDEX idx_trace_id TraceId TYPE bloom_filter(0.01) GRANULARITY 1
+)
+ENGINE = MergeTree
+PARTITION BY toDate(Timestamp)
+ORDER BY (OrgId, ServiceName, SampleType, toStartOfHour(Timestamp), StackHash)
+TTL toDate(Timestamp) + INTERVAL 14 DAY;
-- === v60 ===
-- @@ 2,1
+-- projectRevision: 50c656350d470d86a59a4124114b3b336e5335b9196aa745ddefca82602283b5
-- @@ 1036,1
+    ExpHistogramMetricSizeBytes UInt64,
+    ProfileRowCount UInt64 DEFAULT 0,
+    ProfileSizeBytes UInt64 DEFAULT 0
-- @@ 2684,1
+          0 AS ExpHistogramMetricSizeBytes,
+          0 AS ProfileRowCount,
+          0 AS ProfileSizeBytes
-- @@ 2704,1
+          count() * 300 AS ExpHistogramMetricSizeBytes,
+          0 AS ProfileRowCount,
+          0 AS ProfileSizeBytes
-- @@ 2724,1
+          0 AS ExpHistogramMetricSizeBytes,
+          0 AS ProfileRowCount,
+          0 AS ProfileSizeBytes
-- @@ 2744,1
+          0 AS ExpHistogramMetricSizeBytes,
+          0 AS ProfileRowCount,
+          0 AS ProfileSizeBytes
-- @@ 2764,1
+          0 AS ExpHistogramMetricSizeBytes,
+          0 AS ProfileRowCount,
+          0 AS ProfileSizeBytes
-- @@ 2768,0
+CREATE MATERIALIZED VIEW IF NOT EXISTS service_usage_profiles_mv TO service_usage AS
+SELECT
+          OrgId,
+          ServiceName,
+          toStartOfHour(toDateTime(Timestamp)) AS Hour,
+          0 AS LogCount,
+          0 AS LogSizeBytes,
+          0 AS TraceCount,
+          0 AS TraceSizeBytes,
+          0 AS SumMetricCount,
+          0 AS SumMetricSizeBytes,
+          0 AS GaugeMetricCount,
+          0 AS GaugeMetricSizeBytes,
+          0 AS HistogramMetricCount,
+          0 AS HistogramMetricSizeBytes,
+          0 AS ExpHistogramMetricCount,
+          0 AS ExpHistogramMetricSizeBytes,
+          count() AS ProfileRowCount,
+          sum(length(Frames) * 16 + 200) AS ProfileSizeBytes
+        FROM profiles
+        GROUP BY OrgId, ServiceName, Hour;
+
-- @@ 2784,1
+          0 AS ExpHistogramMetricSizeBytes,
+          0 AS ProfileRowCount,
+          0 AS ProfileSizeBytes
-- === v61 ===
-- @@ 2,1
+-- projectRevision: 5574b979ce9953b73e56fdbba128d2748e4330b4e26e99c70ad12c59f8f2331e
-- @@ 1460,2
+          -- Span attributes are read only when the span has neither an exception
+          -- event nor a status message.
-- @@ 1475,1
+          -- The status message, else the exception's own: an event's message went
+          -- unread, so one throw site with four different failures was one issue.
+          if(StatusMessage = '', _exMsg, StatusMessage) AS _msgText,
+          -- Nothing names this failure but its span (a status code in the type is a
+          -- class, not a name). Without it every such error in a service hashed alike.
+          (_exType = '' OR match(_exType, '^([0-9]+|_OTHER)$'))
+            AND _msgText = '' AND _exStack = '' AND SpanName != '' AS _spanKeyed,
+          if(_spanKeyed, SpanName, _msgText) AS _sigText,
-- @@ 1508,6
+          -- bugs (316k occurrences) collapse into a single issue. Everything
+          -- variable is redacted first, so it cannot reinflate cardinality. See
+          -- ERROR_MSG_REDACTIONS for the order and what is deliberately kept.
-- @@ 1516,0
+            concat(
+              if(_spanKeyed, concat('span:', SpanKind, ' '), ''),
+              substringUTF8(
+              replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(substringUTF8(_sigText, 1, 1000), '\\x1b\\[[0-9;]*m', ''), '^((\\[Error\\]|[\\s\\S]*?DB::Exception:)[\\s\\S]*?)( [Ii]n scope | [Ww]hile processing )[\\s\\S]*', '\\1'), 'RouteNotFound \\(([A-Z]+) [^ \\t\\r\\n]*\\)?', 'RouteNotFound (\\1 PATH)'), '^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) /[^ \\t\\r\\n]* not found([\\r\\n]|$)', '\\1 PATH not found\\2'), '\\bCannot (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) /[^ \\t\\r\\n]*', 'Cannot \\1 PATH'), '\\bRoute (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS):/[^ \\t\\r\\n]* not found', 'Route \\1:PATH not found'), 'No route found for "([A-Z]+) [^"\\r\\n]*"', 'No route found for "\\1 PATH"'), '(^|[ \\t\\r\\n\'"(`=])~/[^ \'"`:,)]*', '\\1PATH'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '\\b[a-z]{2,8}_[a-z]*[A-Z0-9][A-Za-z0-9]{8,}\\b', 'ID'), '\\b[0-9A-HJKMNP-TV-Z]{26}\\b', 'ID'), '\\b(HTTP|[Ss]tatus_?[Cc]ode|[Ss]tatus|returned|code|failed|failed with)(:? ?|=)([1-4][0-9][0-9]|500)\\b', '\\1\\2§\\3'), '\\b(HTTP|[Ss]tatus_?[Cc]ode|[Ss]tatus|returned|code|failed|failed with)(:? ?|=)5(0[1-9]|[1-9][0-9])\\b', '\\1\\2§5xx'), '(^|[^§0-9A-Za-z_.])([1-4][0-9][0-9]|500) (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) ', '\\1§\\2 \\3 '), '(^|[^§0-9A-Za-z_.])5(0[1-9]|[1-9][0-9]) (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) ', '\\1§5xx \\3 '), '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/[^/? \\t\\r\\n\'"`:,)]*[~@%$][^/? \\t\\r\\n\'"`:,)]*', '/#'), '([/.])v[0-9]+(alpha|beta|rc)[0-9]+([./?<> \\t\\r\\n\'"`:,)]|$)', '\\1v#\\2#\\3'), '[.](js|mjs|cjs|jsx|ts|tsx|css|map|json|html|htm|xml|txt|md|csv|pdf|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|wasm|zip|gz|ya?ml|php|py|rb|go|rs|java|sql|log)([/?<> \\t\\r\\n\'"`:,)]|$)', '⸱\\1\\2'), '/[^⸱/?<> \\t\\r\\n\'"`:,)]*[0-9][^0-9⸱/?<> \\t\\r\\n\'"`:,)][^⸱/?<> \\t\\r\\n\'"`:,)]*[0-9][^⸱/?<> \\t\\r\\n\'"`:,)]*([/?<> \\t\\r\\n\'"`:,)]|$)', '/#\\1'), '/[^⸱/?<> \\t\\r\\n\'"`:,)]*[0-9][^0-9⸱/?<> \\t\\r\\n\'"`:,)][^⸱/?<> \\t\\r\\n\'"`:,)]*[0-9][^⸱/?<> \\t\\r\\n\'"`:,)]*([/?<> \\t\\r\\n\'"`:,)]|$)', '/#\\1'), '/[0-9][^⸱/?<> \\t\\r\\n\'"`:,)]{4,}([/?<> \\t\\r\\n\'"`:,)]|$)', '/#\\1'), '/[0-9][^⸱/?<> \\t\\r\\n\'"`:,)]{4,}([/?<> \\t\\r\\n\'"`:,)]|$)', '/#\\1'), '/[^.⸱/?<> \\t\\r\\n\'"`:,)]+[.][^.⸱/?<> \\t\\r\\n\'"`:,)]+([.][^.⸱/?<> \\t\\r\\n\'"`:,)]+)*[.][^A-Z.⸱/?<> \\t\\r\\n\'"`:,)][^.⸱/?<> \\t\\r\\n\'"`:,)]*([/?<> \\t\\r\\n\'"`:,)]|$)', '/#\\2'), '/[^.⸱/?<> \\t\\r\\n\'"`:,)]+([.][^.⸱/?<> \\t\\r\\n\'"`:,)]+)*[.][^A-Z.⸱/?<> \\t\\r\\n\'"`:,)][^.⸱/?<> \\t\\r\\n\'"`:,)]*/', '/#/'), '/[^.⸱/?<> \\t\\r\\n\'"`:,)]+([.][^.⸱/?<> \\t\\r\\n\'"`:,)]+)*[.][^A-Z.⸱/?<> \\t\\r\\n\'"`:,)][^.⸱/?<> \\t\\r\\n\'"`:,)]*/', '/#/'), '⸱', '.'), '\'[^\' ]*([.][.][.]|[*]{3,})[^\' ]*\'', '\'#\''), '"[^" ]*([.][.][.]|[*]{3,})[^" ]*"', '"#"'), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '\'[^\' ]*/[^\' ]*\'|\'[^\' ]{25,}\'', '\'#\''), '"[^" ]*/[^" ]*"|"[^" ]{25,}"', '"#"'), '`[^` ]*/[^` ]*`|`[^` ]{25,}`', '`#`'), '(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{20,})', '\\1⟦\\2⟧'), '⟦([^⟧0-9]*)⟧', '\\1'), '⟦([^⟧A-Z]*)⟧', '\\1'), '⟦([^⟧a-z]*)⟧', '\\1'), '⟦[^⟧]*⟧', '#'), '(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{10,})', '\\1⟦\\2⟧'), '⟦([^⟧]*[_-][^⟧]*)⟧', '\\1'), '⟦(0[xX][0-9a-fA-F]*)⟧', '\\1'), '⟦([^⟧]*[a-z][^⟧]*[A-Z][^⟧]*)⟧', '\\1'), '⟦([^⟧]*[A-Z][^⟧]*[a-z][^⟧]*)⟧', '\\1'), '⟦[^⟧]*[0-9][A-Za-z]+[0-9]+[A-Za-z]+[0-9][^⟧]*⟧', '#'), '⟦([^⟧]*)⟧', '\\1'), '(§[1-4][0-9][0-9]|§500|§5xx)|[0-9a-fA-F-]{6,}|[0-9]+', '\\1#'), '§([1-4][0-9][0-9]|500|5xx)#', '\\1'),
+              1, 120
+            )
+            )
+          ) AS _msgSig,
+          -- The previous version's signature, for the re-key: it read no message
+          -- from an exception event, and nothing from the span.
+          multiIf(
+            _ei > 0 AND StatusMessage = '', '',
+            _isJsonObj, _jsonSig,
-- @@ 1520,14
+          ) AS _prevMsgSig,
-- @@ 1535,1
+            line -> match(line, '^[ \\t]*at |^[ \\t]*File "|^[ \\t]+from [^ ]+:[0-9]+|^[^ \\t@{"\\[]+@[^ \\t]*:[0-9]+|^[ \\t]*[^ \\t@{"\\[]*@([a-z][a-z0-9+.-]*:)?/[^ \\t]*:[0-9]+|^[ \\t]+[^ \\t]+\\.(go|rs):[0-9]+|^[0-9]+ +\\S.* +0x[0-9a-fA-F]+|^[^ \\t]+ \\([^ ()]+\\.go:[0-9]+\\)\\r?$')
-- @@ 1542,5
-- @@ 1548,1
+            line -> replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(line, '@v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*', '@#'), '\\(index [0-9]+\\)', '(index #)'), 'file:///bundle/', ''), 'https?://[^/ )]+', ''), '(^|[ \\t("@])(file://)?([/.][^ \\t()"]*)?/(node_modules|site-packages|dist-packages|gems|pkg/mod)/', '\\1\\4/'), '([/-])v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*/', '\\1#/'), '(/python)[0-9]+\\.[0-9]+/', '\\1#/'), '(/\\$bunfs|[A-Z]:/~BUN)/root/', ''), '(\\$\\$Lambda|\\$Proxy|jdk\\.proxy|Generated[A-Za-z]*Accessor)\\$?[0-9]+', '\\1'), '(\\$(HibernateProxy|ByteBuddy|MockitoMock))\\$[A-Za-z0-9]+', '\\1'), '(-[A-Za-z0-9_-]{8})+\\.js', '.js'), '(-[A-Za-z0-9_-]{8})+\\.css', '.css'), '(/_astro/[^/ ).]+)\\.[A-Za-z0-9_-]{8}\\.js', '\\1.js'), ':[0-9]+|line [0-9]+|0x[0-9a-fA-F]+|[0-9a-fA-F]{8,}|[0-9]{6,}', ''), '^([ \\t]*at (async |new )?)([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$]))([.]([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$])))* \\(', '\\1('), '^([ \\t]*at (async |new )?)(([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$]))[.])+([^ ()]+ \\()', '\\1\\6'), '^[</.]*([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$]))([</.]+([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$])))*[</.]*@', '@'), '^(([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$]))[</.]+)+([^@ \\t]+@)', '\\4'),
-- @@ 1565,0
+          arrayFilter(
+            line -> match(line, '^[ \\t]*at |^[ \\t]*File "|^[ \\t]+from [^ ]+:[0-9]+|^[^ \\t@{"\\[]+@[^ \\t]*:[0-9]+|^[ \\t]*[^ \\t@{"\\[]*@([a-z][a-z0-9+.-]*:)?/[^ \\t]*:[0-9]+|^[ \\t]+[^ \\t]+\\.(go|rs):[0-9]+|^[0-9]+ +\\S.* +0x[0-9a-fA-F]+')
+              AND position(line, '(definition)') = 0
+              AND NOT match(line, '^[ \\t]*at \\[')
+              AND NOT match(line, '^[ \\t]*at ([^(:]|:[^0-9])*:?$')
+              AND NOT match(line, '^[ \\t]*at ([^(]* \\()?(<anonymous>\\)?$|native(:|\\)|$)|node:|ext:)'),
+            splitByChar('\n', _exStack)
+          ) AS _prevFrameLines,
+          arrayMap(
+            line -> replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(line, '@v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*', '@#'), '\\(index [0-9]+\\)', '(index #)'), 'file:///bundle/', ''), 'https?://[^/ )]+', ''), '(^|[ \\t("@])(file://)?([/.][^ \\t()"]*)?/(node_modules|site-packages|dist-packages|gems|pkg/mod)/', '\\1\\4/'), '([/-])v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*/', '\\1#/'), '(/python)[0-9]+\\.[0-9]+/', '\\1#/'), '(/\\$bunfs|[A-Z]:/~BUN)/root/', ''), '(\\$\\$Lambda|\\$Proxy|jdk\\.proxy|Generated[A-Za-z]*Accessor)\\$?[0-9]+', '\\1'), '(\\$(HibernateProxy|ByteBuddy|MockitoMock))\\$[A-Za-z0-9]+', '\\1'), '(-[A-Za-z0-9_-]{8})+\\.js', '.js'), '(-[A-Za-z0-9_-]{8})+\\.css', '.css'), '(/_astro/[^/ ).]+)\\.[A-Za-z0-9_-]{8}\\.js', '\\1.js'), ':[0-9]+|line [0-9]+|0x[0-9a-fA-F]+|[0-9a-fA-F]{8,}|[0-9]{6,}', ''),
+            arraySlice(
+              -- Python prints the outermost frame first: read it from the raise site.
+              if(match(_prevFrameLines[1], '^[ \\t]*File "'), arrayReverse(_prevFrameLines), _prevFrameLines),
+              1, 10
+            )
+          ) AS _prevNormFrames,
+          -- A repeat (two anonymous closures in one bundle, or recursion) collapses
+          -- so it does not use up the frames the hash keeps.
+          arrayFilter((frame, i) -> i = 1 OR frame != _prevNormFrames[i - 1], _prevNormFrames, arrayEnumerate(_prevNormFrames)) AS _prevDistinctFrames,
+          -- The application's own frames: a dependency's or a runtime's frames vary with
+          -- its internals and version. A stack with none keeps every frame.
+          arrayFilter(frame -> NOT match(frame, '(^|[ \\t("@/])(node_modules|site-packages|dist-packages|gems|pkg/mod)/|/python#/|/ruby/#/|/usr/local/go/src/|/rustc/|\\.cargo/registry/|^[ \\t]*at (java|javax|jdk|sun|kotlin|kotlinx|scala)\\.'), _prevDistinctFrames) AS _prevAppFrames,
+          -- A namespaced type plus its message names one failure: keep only the
+          -- throw site. With no message the frames are all that is left; keep 3.
+          if(position(_exType, '/') > 0 AND _prevMsgSig != '', 1, 3) AS _prevMaxFrames,
+          arraySlice(if(length(_prevAppFrames) > 0, _prevAppFrames, _prevDistinctFrames), 1, _prevMaxFrames) AS _prevTopFrames,
-- @@ 1567,2
+          arrayStringConcat(_prevTopFrames, '\n') AS _prevFpFrames,
-- @@ 1572,1
+            cityHash64(OrgId, ServiceName, _exType, _fpFrames, _msgSig, 'fp5')
-- @@ 1574,0
+          -- A span-keyed error leaves a bucket that held every span: no previous hash.
-- @@ 1575,1
+            _customFp != '' OR _spanKeyed,
-- @@ 1577,1
+            cityHash64(OrgId, ServiceName, _exType, _prevFpFrames, _prevMsgSig, 'fp4')
-- @@ 1595,0
+            _spanKeyed, concat(
+              leftUTF8(SpanName, 150),
+              ' (', if(_exType = '', 'no exception', _exType), ')'
+            ),
-- @@ 1612,1
+          if(_exType != '' AND NOT _spanKeyed, _exType, _statusLabel) AS _errorLabel,
-- @@ 1660,2
+          -- Span attributes are read only when the span has neither an exception
+          -- event nor a status message.
-- @@ 1675,1
+          -- The status message, else the exception's own: an event's message went
+          -- unread, so one throw site with four different failures was one issue.
+          if(StatusMessage = '', _exMsg, StatusMessage) AS _msgText,
+          -- Nothing names this failure but its span (a status code in the type is a
+          -- class, not a name). Without it every such error in a service hashed alike.
+          (_exType = '' OR match(_exType, '^([0-9]+|_OTHER)$'))
+            AND _msgText = '' AND _exStack = '' AND SpanName != '' AS _spanKeyed,
+          if(_spanKeyed, SpanName, _msgText) AS _sigText,
-- @@ 1708,6
+          -- bugs (316k occurrences) collapse into a single issue. Everything
+          -- variable is redacted first, so it cannot reinflate cardinality. See
+          -- ERROR_MSG_REDACTIONS for the order and what is deliberately kept.
-- @@ 1716,0
+            concat(
+              if(_spanKeyed, concat('span:', SpanKind, ' '), ''),
+              substringUTF8(
+              replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(substringUTF8(_sigText, 1, 1000), '\\x1b\\[[0-9;]*m', ''), '^((\\[Error\\]|[\\s\\S]*?DB::Exception:)[\\s\\S]*?)( [Ii]n scope | [Ww]hile processing )[\\s\\S]*', '\\1'), 'RouteNotFound \\(([A-Z]+) [^ \\t\\r\\n]*\\)?', 'RouteNotFound (\\1 PATH)'), '^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) /[^ \\t\\r\\n]* not found([\\r\\n]|$)', '\\1 PATH not found\\2'), '\\bCannot (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) /[^ \\t\\r\\n]*', 'Cannot \\1 PATH'), '\\bRoute (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS):/[^ \\t\\r\\n]* not found', 'Route \\1:PATH not found'), 'No route found for "([A-Z]+) [^"\\r\\n]*"', 'No route found for "\\1 PATH"'), '(^|[ \\t\\r\\n\'"(`=])~/[^ \'"`:,)]*', '\\1PATH'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '\\b[a-z]{2,8}_[a-z]*[A-Z0-9][A-Za-z0-9]{8,}\\b', 'ID'), '\\b[0-9A-HJKMNP-TV-Z]{26}\\b', 'ID'), '\\b(HTTP|[Ss]tatus_?[Cc]ode|[Ss]tatus|returned|code|failed|failed with)(:? ?|=)([1-4][0-9][0-9]|500)\\b', '\\1\\2§\\3'), '\\b(HTTP|[Ss]tatus_?[Cc]ode|[Ss]tatus|returned|code|failed|failed with)(:? ?|=)5(0[1-9]|[1-9][0-9])\\b', '\\1\\2§5xx'), '(^|[^§0-9A-Za-z_.])([1-4][0-9][0-9]|500) (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) ', '\\1§\\2 \\3 '), '(^|[^§0-9A-Za-z_.])5(0[1-9]|[1-9][0-9]) (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) ', '\\1§5xx \\3 '), '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/[^/? \\t\\r\\n\'"`:,)]*[~@%$][^/? \\t\\r\\n\'"`:,)]*', '/#'), '([/.])v[0-9]+(alpha|beta|rc)[0-9]+([./?<> \\t\\r\\n\'"`:,)]|$)', '\\1v#\\2#\\3'), '[.](js|mjs|cjs|jsx|ts|tsx|css|map|json|html|htm|xml|txt|md|csv|pdf|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|wasm|zip|gz|ya?ml|php|py|rb|go|rs|java|sql|log)([/?<> \\t\\r\\n\'"`:,)]|$)', '⸱\\1\\2'), '/[^⸱/?<> \\t\\r\\n\'"`:,)]*[0-9][^0-9⸱/?<> \\t\\r\\n\'"`:,)][^⸱/?<> \\t\\r\\n\'"`:,)]*[0-9][^⸱/?<> \\t\\r\\n\'"`:,)]*([/?<> \\t\\r\\n\'"`:,)]|$)', '/#\\1'), '/[^⸱/?<> \\t\\r\\n\'"`:,)]*[0-9][^0-9⸱/?<> \\t\\r\\n\'"`:,)][^⸱/?<> \\t\\r\\n\'"`:,)]*[0-9][^⸱/?<> \\t\\r\\n\'"`:,)]*([/?<> \\t\\r\\n\'"`:,)]|$)', '/#\\1'), '/[0-9][^⸱/?<> \\t\\r\\n\'"`:,)]{4,}([/?<> \\t\\r\\n\'"`:,)]|$)', '/#\\1'), '/[0-9][^⸱/?<> \\t\\r\\n\'"`:,)]{4,}([/?<> \\t\\r\\n\'"`:,)]|$)', '/#\\1'), '/[^.⸱/?<> \\t\\r\\n\'"`:,)]+[.][^.⸱/?<> \\t\\r\\n\'"`:,)]+([.][^.⸱/?<> \\t\\r\\n\'"`:,)]+)*[.][^A-Z.⸱/?<> \\t\\r\\n\'"`:,)][^.⸱/?<> \\t\\r\\n\'"`:,)]*([/?<> \\t\\r\\n\'"`:,)]|$)', '/#\\2'), '/[^.⸱/?<> \\t\\r\\n\'"`:,)]+([.][^.⸱/?<> \\t\\r\\n\'"`:,)]+)*[.][^A-Z.⸱/?<> \\t\\r\\n\'"`:,)][^.⸱/?<> \\t\\r\\n\'"`:,)]*/', '/#/'), '/[^.⸱/?<> \\t\\r\\n\'"`:,)]+([.][^.⸱/?<> \\t\\r\\n\'"`:,)]+)*[.][^A-Z.⸱/?<> \\t\\r\\n\'"`:,)][^.⸱/?<> \\t\\r\\n\'"`:,)]*/', '/#/'), '⸱', '.'), '\'[^\' ]*([.][.][.]|[*]{3,})[^\' ]*\'', '\'#\''), '"[^" ]*([.][.][.]|[*]{3,})[^" ]*"', '"#"'), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '\'[^\' ]*/[^\' ]*\'|\'[^\' ]{25,}\'', '\'#\''), '"[^" ]*/[^" ]*"|"[^" ]{25,}"', '"#"'), '`[^` ]*/[^` ]*`|`[^` ]{25,}`', '`#`'), '(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{20,})', '\\1⟦\\2⟧'), '⟦([^⟧0-9]*)⟧', '\\1'), '⟦([^⟧A-Z]*)⟧', '\\1'), '⟦([^⟧a-z]*)⟧', '\\1'), '⟦[^⟧]*⟧', '#'), '(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{10,})', '\\1⟦\\2⟧'), '⟦([^⟧]*[_-][^⟧]*)⟧', '\\1'), '⟦(0[xX][0-9a-fA-F]*)⟧', '\\1'), '⟦([^⟧]*[a-z][^⟧]*[A-Z][^⟧]*)⟧', '\\1'), '⟦([^⟧]*[A-Z][^⟧]*[a-z][^⟧]*)⟧', '\\1'), '⟦[^⟧]*[0-9][A-Za-z]+[0-9]+[A-Za-z]+[0-9][^⟧]*⟧', '#'), '⟦([^⟧]*)⟧', '\\1'), '(§[1-4][0-9][0-9]|§500|§5xx)|[0-9a-fA-F-]{6,}|[0-9]+', '\\1#'), '§([1-4][0-9][0-9]|500|5xx)#', '\\1'),
+              1, 120
+            )
+            )
+          ) AS _msgSig,
+          -- The previous version's signature, for the re-key: it read no message
+          -- from an exception event, and nothing from the span.
+          multiIf(
+            _ei > 0 AND StatusMessage = '', '',
+            _isJsonObj, _jsonSig,
-- @@ 1720,14
+          ) AS _prevMsgSig,
-- @@ 1735,1
+            line -> match(line, '^[ \\t]*at |^[ \\t]*File "|^[ \\t]+from [^ ]+:[0-9]+|^[^ \\t@{"\\[]+@[^ \\t]*:[0-9]+|^[ \\t]*[^ \\t@{"\\[]*@([a-z][a-z0-9+.-]*:)?/[^ \\t]*:[0-9]+|^[ \\t]+[^ \\t]+\\.(go|rs):[0-9]+|^[0-9]+ +\\S.* +0x[0-9a-fA-F]+|^[^ \\t]+ \\([^ ()]+\\.go:[0-9]+\\)\\r?$')
-- @@ 1742,5
-- @@ 1748,1
+            line -> replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(line, '@v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*', '@#'), '\\(index [0-9]+\\)', '(index #)'), 'file:///bundle/', ''), 'https?://[^/ )]+', ''), '(^|[ \\t("@])(file://)?([/.][^ \\t()"]*)?/(node_modules|site-packages|dist-packages|gems|pkg/mod)/', '\\1\\4/'), '([/-])v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*/', '\\1#/'), '(/python)[0-9]+\\.[0-9]+/', '\\1#/'), '(/\\$bunfs|[A-Z]:/~BUN)/root/', ''), '(\\$\\$Lambda|\\$Proxy|jdk\\.proxy|Generated[A-Za-z]*Accessor)\\$?[0-9]+', '\\1'), '(\\$(HibernateProxy|ByteBuddy|MockitoMock))\\$[A-Za-z0-9]+', '\\1'), '(-[A-Za-z0-9_-]{8})+\\.js', '.js'), '(-[A-Za-z0-9_-]{8})+\\.css', '.css'), '(/_astro/[^/ ).]+)\\.[A-Za-z0-9_-]{8}\\.js', '\\1.js'), ':[0-9]+|line [0-9]+|0x[0-9a-fA-F]+|[0-9a-fA-F]{8,}|[0-9]{6,}', ''), '^([ \\t]*at (async |new )?)([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$]))([.]([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$])))* \\(', '\\1('), '^([ \\t]*at (async |new )?)(([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$]))[.])+([^ ()]+ \\()', '\\1\\6'), '^[</.]*([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$]))([</.]+([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$])))*[</.]*@', '@'), '^(([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$]))[</.]+)+([^@ \\t]+@)', '\\4'),
-- @@ 1765,0
+          arrayFilter(
+            line -> match(line, '^[ \\t]*at |^[ \\t]*File "|^[ \\t]+from [^ ]+:[0-9]+|^[^ \\t@{"\\[]+@[^ \\t]*:[0-9]+|^[ \\t]*[^ \\t@{"\\[]*@([a-z][a-z0-9+.-]*:)?/[^ \\t]*:[0-9]+|^[ \\t]+[^ \\t]+\\.(go|rs):[0-9]+|^[0-9]+ +\\S.* +0x[0-9a-fA-F]+')
+              AND position(line, '(definition)') = 0
+              AND NOT match(line, '^[ \\t]*at \\[')
+              AND NOT match(line, '^[ \\t]*at ([^(:]|:[^0-9])*:?$')
+              AND NOT match(line, '^[ \\t]*at ([^(]* \\()?(<anonymous>\\)?$|native(:|\\)|$)|node:|ext:)'),
+            splitByChar('\n', _exStack)
+          ) AS _prevFrameLines,
+          arrayMap(
+            line -> replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(line, '@v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*', '@#'), '\\(index [0-9]+\\)', '(index #)'), 'file:///bundle/', ''), 'https?://[^/ )]+', ''), '(^|[ \\t("@])(file://)?([/.][^ \\t()"]*)?/(node_modules|site-packages|dist-packages|gems|pkg/mod)/', '\\1\\4/'), '([/-])v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*/', '\\1#/'), '(/python)[0-9]+\\.[0-9]+/', '\\1#/'), '(/\\$bunfs|[A-Z]:/~BUN)/root/', ''), '(\\$\\$Lambda|\\$Proxy|jdk\\.proxy|Generated[A-Za-z]*Accessor)\\$?[0-9]+', '\\1'), '(\\$(HibernateProxy|ByteBuddy|MockitoMock))\\$[A-Za-z0-9]+', '\\1'), '(-[A-Za-z0-9_-]{8})+\\.js', '.js'), '(-[A-Za-z0-9_-]{8})+\\.css', '.css'), '(/_astro/[^/ ).]+)\\.[A-Za-z0-9_-]{8}\\.js', '\\1.js'), ':[0-9]+|line [0-9]+|0x[0-9a-fA-F]+|[0-9a-fA-F]{8,}|[0-9]{6,}', ''),
+            arraySlice(
+              -- Python prints the outermost frame first: read it from the raise site.
+              if(match(_prevFrameLines[1], '^[ \\t]*File "'), arrayReverse(_prevFrameLines), _prevFrameLines),
+              1, 10
+            )
+          ) AS _prevNormFrames,
+          -- A repeat (two anonymous closures in one bundle, or recursion) collapses
+          -- so it does not use up the frames the hash keeps.
+          arrayFilter((frame, i) -> i = 1 OR frame != _prevNormFrames[i - 1], _prevNormFrames, arrayEnumerate(_prevNormFrames)) AS _prevDistinctFrames,
+          -- The application's own frames: a dependency's or a runtime's frames vary with
+          -- its internals and version. A stack with none keeps every frame.
+          arrayFilter(frame -> NOT match(frame, '(^|[ \\t("@/])(node_modules|site-packages|dist-packages|gems|pkg/mod)/|/python#/|/ruby/#/|/usr/local/go/src/|/rustc/|\\.cargo/registry/|^[ \\t]*at (java|javax|jdk|sun|kotlin|kotlinx|scala)\\.'), _prevDistinctFrames) AS _prevAppFrames,
+          -- A namespaced type plus its message names one failure: keep only the
+          -- throw site. With no message the frames are all that is left; keep 3.
+          if(position(_exType, '/') > 0 AND _prevMsgSig != '', 1, 3) AS _prevMaxFrames,
+          arraySlice(if(length(_prevAppFrames) > 0, _prevAppFrames, _prevDistinctFrames), 1, _prevMaxFrames) AS _prevTopFrames,
-- @@ 1767,2
+          arrayStringConcat(_prevTopFrames, '\n') AS _prevFpFrames,
-- @@ 1772,1
+            cityHash64(OrgId, ServiceName, _exType, _fpFrames, _msgSig, 'fp5')
-- @@ 1774,0
+          -- A span-keyed error leaves a bucket that held every span: no previous hash.
-- @@ 1775,1
+            _customFp != '' OR _spanKeyed,
-- @@ 1777,1
+            cityHash64(OrgId, ServiceName, _exType, _prevFpFrames, _prevMsgSig, 'fp4')
-- @@ 1795,0
+            _spanKeyed, concat(
+              leftUTF8(SpanName, 150),
+              ' (', if(_exType = '', 'no exception', _exType), ')'
+            ),
-- @@ 1812,1
+          if(_exType != '' AND NOT _spanKeyed, _exType, _statusLabel) AS _errorLabel,
-- @@ 1860,2
+          -- Span attributes are read only when the span has neither an exception
+          -- event nor a status message.
-- @@ 1875,1
+          -- The status message, else the exception's own: an event's message went
+          -- unread, so one throw site with four different failures was one issue.
+          if(StatusMessage = '', _exMsg, StatusMessage) AS _msgText,
+          -- Nothing names this failure but its span (a status code in the type is a
+          -- class, not a name). Without it every such error in a service hashed alike.
+          (_exType = '' OR match(_exType, '^([0-9]+|_OTHER)$'))
+            AND _msgText = '' AND _exStack = '' AND SpanName != '' AS _spanKeyed,
+          if(_spanKeyed, SpanName, _msgText) AS _sigText,
-- @@ 1908,6
+          -- bugs (316k occurrences) collapse into a single issue. Everything
+          -- variable is redacted first, so it cannot reinflate cardinality. See
+          -- ERROR_MSG_REDACTIONS for the order and what is deliberately kept.
-- @@ 1916,0
+            concat(
+              if(_spanKeyed, concat('span:', SpanKind, ' '), ''),
+              substringUTF8(
+              replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(substringUTF8(_sigText, 1, 1000), '\\x1b\\[[0-9;]*m', ''), '^((\\[Error\\]|[\\s\\S]*?DB::Exception:)[\\s\\S]*?)( [Ii]n scope | [Ww]hile processing )[\\s\\S]*', '\\1'), 'RouteNotFound \\(([A-Z]+) [^ \\t\\r\\n]*\\)?', 'RouteNotFound (\\1 PATH)'), '^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) /[^ \\t\\r\\n]* not found([\\r\\n]|$)', '\\1 PATH not found\\2'), '\\bCannot (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) /[^ \\t\\r\\n]*', 'Cannot \\1 PATH'), '\\bRoute (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS):/[^ \\t\\r\\n]* not found', 'Route \\1:PATH not found'), 'No route found for "([A-Z]+) [^"\\r\\n]*"', 'No route found for "\\1 PATH"'), '(^|[ \\t\\r\\n\'"(`=])~/[^ \'"`:,)]*', '\\1PATH'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '\\b[a-z]{2,8}_[a-z]*[A-Z0-9][A-Za-z0-9]{8,}\\b', 'ID'), '\\b[0-9A-HJKMNP-TV-Z]{26}\\b', 'ID'), '\\b(HTTP|[Ss]tatus_?[Cc]ode|[Ss]tatus|returned|code|failed|failed with)(:? ?|=)([1-4][0-9][0-9]|500)\\b', '\\1\\2§\\3'), '\\b(HTTP|[Ss]tatus_?[Cc]ode|[Ss]tatus|returned|code|failed|failed with)(:? ?|=)5(0[1-9]|[1-9][0-9])\\b', '\\1\\2§5xx'), '(^|[^§0-9A-Za-z_.])([1-4][0-9][0-9]|500) (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) ', '\\1§\\2 \\3 '), '(^|[^§0-9A-Za-z_.])5(0[1-9]|[1-9][0-9]) (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) ', '\\1§5xx \\3 '), '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/[^/? \\t\\r\\n\'"`:,)]*[~@%$][^/? \\t\\r\\n\'"`:,)]*', '/#'), '([/.])v[0-9]+(alpha|beta|rc)[0-9]+([./?<> \\t\\r\\n\'"`:,)]|$)', '\\1v#\\2#\\3'), '[.](js|mjs|cjs|jsx|ts|tsx|css|map|json|html|htm|xml|txt|md|csv|pdf|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|wasm|zip|gz|ya?ml|php|py|rb|go|rs|java|sql|log)([/?<> \\t\\r\\n\'"`:,)]|$)', '⸱\\1\\2'), '/[^⸱/?<> \\t\\r\\n\'"`:,)]*[0-9][^0-9⸱/?<> \\t\\r\\n\'"`:,)][^⸱/?<> \\t\\r\\n\'"`:,)]*[0-9][^⸱/?<> \\t\\r\\n\'"`:,)]*([/?<> \\t\\r\\n\'"`:,)]|$)', '/#\\1'), '/[^⸱/?<> \\t\\r\\n\'"`:,)]*[0-9][^0-9⸱/?<> \\t\\r\\n\'"`:,)][^⸱/?<> \\t\\r\\n\'"`:,)]*[0-9][^⸱/?<> \\t\\r\\n\'"`:,)]*([/?<> \\t\\r\\n\'"`:,)]|$)', '/#\\1'), '/[0-9][^⸱/?<> \\t\\r\\n\'"`:,)]{4,}([/?<> \\t\\r\\n\'"`:,)]|$)', '/#\\1'), '/[0-9][^⸱/?<> \\t\\r\\n\'"`:,)]{4,}([/?<> \\t\\r\\n\'"`:,)]|$)', '/#\\1'), '/[^.⸱/?<> \\t\\r\\n\'"`:,)]+[.][^.⸱/?<> \\t\\r\\n\'"`:,)]+([.][^.⸱/?<> \\t\\r\\n\'"`:,)]+)*[.][^A-Z.⸱/?<> \\t\\r\\n\'"`:,)][^.⸱/?<> \\t\\r\\n\'"`:,)]*([/?<> \\t\\r\\n\'"`:,)]|$)', '/#\\2'), '/[^.⸱/?<> \\t\\r\\n\'"`:,)]+([.][^.⸱/?<> \\t\\r\\n\'"`:,)]+)*[.][^A-Z.⸱/?<> \\t\\r\\n\'"`:,)][^.⸱/?<> \\t\\r\\n\'"`:,)]*/', '/#/'), '/[^.⸱/?<> \\t\\r\\n\'"`:,)]+([.][^.⸱/?<> \\t\\r\\n\'"`:,)]+)*[.][^A-Z.⸱/?<> \\t\\r\\n\'"`:,)][^.⸱/?<> \\t\\r\\n\'"`:,)]*/', '/#/'), '⸱', '.'), '\'[^\' ]*([.][.][.]|[*]{3,})[^\' ]*\'', '\'#\''), '"[^" ]*([.][.][.]|[*]{3,})[^" ]*"', '"#"'), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '\'[^\' ]*/[^\' ]*\'|\'[^\' ]{25,}\'', '\'#\''), '"[^" ]*/[^" ]*"|"[^" ]{25,}"', '"#"'), '`[^` ]*/[^` ]*`|`[^` ]{25,}`', '`#`'), '(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{20,})', '\\1⟦\\2⟧'), '⟦([^⟧0-9]*)⟧', '\\1'), '⟦([^⟧A-Z]*)⟧', '\\1'), '⟦([^⟧a-z]*)⟧', '\\1'), '⟦[^⟧]*⟧', '#'), '(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{10,})', '\\1⟦\\2⟧'), '⟦([^⟧]*[_-][^⟧]*)⟧', '\\1'), '⟦(0[xX][0-9a-fA-F]*)⟧', '\\1'), '⟦([^⟧]*[a-z][^⟧]*[A-Z][^⟧]*)⟧', '\\1'), '⟦([^⟧]*[A-Z][^⟧]*[a-z][^⟧]*)⟧', '\\1'), '⟦[^⟧]*[0-9][A-Za-z]+[0-9]+[A-Za-z]+[0-9][^⟧]*⟧', '#'), '⟦([^⟧]*)⟧', '\\1'), '(§[1-4][0-9][0-9]|§500|§5xx)|[0-9a-fA-F-]{6,}|[0-9]+', '\\1#'), '§([1-4][0-9][0-9]|500|5xx)#', '\\1'),
+              1, 120
+            )
+            )
+          ) AS _msgSig,
+          -- The previous version's signature, for the re-key: it read no message
+          -- from an exception event, and nothing from the span.
+          multiIf(
+            _ei > 0 AND StatusMessage = '', '',
+            _isJsonObj, _jsonSig,
-- @@ 1920,14
+          ) AS _prevMsgSig,
-- @@ 1935,1
+            line -> match(line, '^[ \\t]*at |^[ \\t]*File "|^[ \\t]+from [^ ]+:[0-9]+|^[^ \\t@{"\\[]+@[^ \\t]*:[0-9]+|^[ \\t]*[^ \\t@{"\\[]*@([a-z][a-z0-9+.-]*:)?/[^ \\t]*:[0-9]+|^[ \\t]+[^ \\t]+\\.(go|rs):[0-9]+|^[0-9]+ +\\S.* +0x[0-9a-fA-F]+|^[^ \\t]+ \\([^ ()]+\\.go:[0-9]+\\)\\r?$')
-- @@ 1942,5
-- @@ 1948,1
+            line -> replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(line, '@v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*', '@#'), '\\(index [0-9]+\\)', '(index #)'), 'file:///bundle/', ''), 'https?://[^/ )]+', ''), '(^|[ \\t("@])(file://)?([/.][^ \\t()"]*)?/(node_modules|site-packages|dist-packages|gems|pkg/mod)/', '\\1\\4/'), '([/-])v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*/', '\\1#/'), '(/python)[0-9]+\\.[0-9]+/', '\\1#/'), '(/\\$bunfs|[A-Z]:/~BUN)/root/', ''), '(\\$\\$Lambda|\\$Proxy|jdk\\.proxy|Generated[A-Za-z]*Accessor)\\$?[0-9]+', '\\1'), '(\\$(HibernateProxy|ByteBuddy|MockitoMock))\\$[A-Za-z0-9]+', '\\1'), '(-[A-Za-z0-9_-]{8})+\\.js', '.js'), '(-[A-Za-z0-9_-]{8})+\\.css', '.css'), '(/_astro/[^/ ).]+)\\.[A-Za-z0-9_-]{8}\\.js', '\\1.js'), ':[0-9]+|line [0-9]+|0x[0-9a-fA-F]+|[0-9a-fA-F]{8,}|[0-9]{6,}', ''), '^([ \\t]*at (async |new )?)([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$]))([.]([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$])))* \\(', '\\1('), '^([ \\t]*at (async |new )?)(([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$]))[.])+([^ ()]+ \\()', '\\1\\6'), '^[</.]*([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$]))([</.]+([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$])))*[</.]*@', '@'), '^(([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$]))[</.]+)+([^@ \\t]+@)', '\\4'),
-- @@ 1965,0
+          arrayFilter(
+            line -> match(line, '^[ \\t]*at |^[ \\t]*File "|^[ \\t]+from [^ ]+:[0-9]+|^[^ \\t@{"\\[]+@[^ \\t]*:[0-9]+|^[ \\t]*[^ \\t@{"\\[]*@([a-z][a-z0-9+.-]*:)?/[^ \\t]*:[0-9]+|^[ \\t]+[^ \\t]+\\.(go|rs):[0-9]+|^[0-9]+ +\\S.* +0x[0-9a-fA-F]+')
+              AND position(line, '(definition)') = 0
+              AND NOT match(line, '^[ \\t]*at \\[')
+              AND NOT match(line, '^[ \\t]*at ([^(:]|:[^0-9])*:?$')
+              AND NOT match(line, '^[ \\t]*at ([^(]* \\()?(<anonymous>\\)?$|native(:|\\)|$)|node:|ext:)'),
+            splitByChar('\n', _exStack)
+          ) AS _prevFrameLines,
+          arrayMap(
+            line -> replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(line, '@v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*', '@#'), '\\(index [0-9]+\\)', '(index #)'), 'file:///bundle/', ''), 'https?://[^/ )]+', ''), '(^|[ \\t("@])(file://)?([/.][^ \\t()"]*)?/(node_modules|site-packages|dist-packages|gems|pkg/mod)/', '\\1\\4/'), '([/-])v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*/', '\\1#/'), '(/python)[0-9]+\\.[0-9]+/', '\\1#/'), '(/\\$bunfs|[A-Z]:/~BUN)/root/', ''), '(\\$\\$Lambda|\\$Proxy|jdk\\.proxy|Generated[A-Za-z]*Accessor)\\$?[0-9]+', '\\1'), '(\\$(HibernateProxy|ByteBuddy|MockitoMock))\\$[A-Za-z0-9]+', '\\1'), '(-[A-Za-z0-9_-]{8})+\\.js', '.js'), '(-[A-Za-z0-9_-]{8})+\\.css', '.css'), '(/_astro/[^/ ).]+)\\.[A-Za-z0-9_-]{8}\\.js', '\\1.js'), ':[0-9]+|line [0-9]+|0x[0-9a-fA-F]+|[0-9a-fA-F]{8,}|[0-9]{6,}', ''),
+            arraySlice(
+              -- Python prints the outermost frame first: read it from the raise site.
+              if(match(_prevFrameLines[1], '^[ \\t]*File "'), arrayReverse(_prevFrameLines), _prevFrameLines),
+              1, 10
+            )
+          ) AS _prevNormFrames,
+          -- A repeat (two anonymous closures in one bundle, or recursion) collapses
+          -- so it does not use up the frames the hash keeps.
+          arrayFilter((frame, i) -> i = 1 OR frame != _prevNormFrames[i - 1], _prevNormFrames, arrayEnumerate(_prevNormFrames)) AS _prevDistinctFrames,
+          -- The application's own frames: a dependency's or a runtime's frames vary with
+          -- its internals and version. A stack with none keeps every frame.
+          arrayFilter(frame -> NOT match(frame, '(^|[ \\t("@/])(node_modules|site-packages|dist-packages|gems|pkg/mod)/|/python#/|/ruby/#/|/usr/local/go/src/|/rustc/|\\.cargo/registry/|^[ \\t]*at (java|javax|jdk|sun|kotlin|kotlinx|scala)\\.'), _prevDistinctFrames) AS _prevAppFrames,
+          -- A namespaced type plus its message names one failure: keep only the
+          -- throw site. With no message the frames are all that is left; keep 3.
+          if(position(_exType, '/') > 0 AND _prevMsgSig != '', 1, 3) AS _prevMaxFrames,
+          arraySlice(if(length(_prevAppFrames) > 0, _prevAppFrames, _prevDistinctFrames), 1, _prevMaxFrames) AS _prevTopFrames,
-- @@ 1967,2
+          arrayStringConcat(_prevTopFrames, '\n') AS _prevFpFrames,
-- @@ 1972,1
+            cityHash64(OrgId, ServiceName, _exType, _fpFrames, _msgSig, 'fp5')
-- @@ 1974,0
+          -- A span-keyed error leaves a bucket that held every span: no previous hash.
-- @@ 1975,1
+            _customFp != '' OR _spanKeyed,
-- @@ 1977,1
+            cityHash64(OrgId, ServiceName, _exType, _prevFpFrames, _prevMsgSig, 'fp4')
-- @@ 1995,0
+            _spanKeyed, concat(
+              leftUTF8(SpanName, 150),
+              ' (', if(_exType = '', 'no exception', _exType), ')'
+            ),
-- @@ 2012,1
+          if(_exType != '' AND NOT _spanKeyed, _exType, _statusLabel) AS _errorLabel,
-- === v62 ===
-- @@ 2,1
+-- projectRevision: 783032c284d4e59c87a9d8409c2279e8dedd3568ea34128f0fa9adbaa0eb45ec
-- @@ 1288,0
+CREATE TABLE IF NOT EXISTS user_activity_daily (
+    OrgId LowCardinality(String),
+    ServiceNamespace LowCardinality(String),
+    UserId String,
+    Day DateTime,
+    ServiceName LowCardinality(String),
+    RequestCount SimpleAggregateFunction(sum, UInt64),
+    FailedRequestCount SimpleAggregateFunction(sum, UInt64),
+    ErrorSpanCount SimpleAggregateFunction(sum, UInt64),
+    LogCount SimpleAggregateFunction(sum, UInt64),
+    ErrorLogCount SimpleAggregateFunction(sum, UInt64),
+    SessionIds AggregateFunction(uniqIf, String, UInt8)
+)
+ENGINE = AggregatingMergeTree
+PARTITION BY toYYYYMM(Day)
+ORDER BY (OrgId, ServiceNamespace, UserId, Day, ServiceName)
+TTL toDate(Day) + INTERVAL 365 DAY;
+
-- @@ 3165,0
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS user_activity_daily_mv TO user_activity_daily AS
+SELECT
+          OrgId,
+          ServiceNamespace,
+          UserId,
+          toStartOfDay(Hour) AS Day,
+          ServiceName,
+          sum(RequestCount) AS RequestCount,
+          sum(FailedRequestCount) AS FailedRequestCount,
+          sum(ErrorSpanCount) AS ErrorSpanCount,
+          sum(LogCount) AS LogCount,
+          sum(ErrorLogCount) AS ErrorLogCount,
+          uniqIfMergeState(SessionIds) AS SessionIds
+        FROM user_activity_hourly
+        GROUP BY OrgId, ServiceNamespace, UserId, Day, ServiceName;
-- === v63 ===
-- @@ 2,1
+-- projectRevision: 558b4b666e8b5360b6f6555d2fc334b32e6f6efbc441cdf264a46bd1c1dbc7da
-- @@ 559,0
+CREATE TABLE IF NOT EXISTS person_properties (
+    OrgId LowCardinality(String),
+    Kind LowCardinality(String),
+    Id String,
+    Key String,
+    SetAt SimpleAggregateFunction(max, DateTime64(9)),
+    SetValue AggregateFunction(argMaxIf, String, DateTime64(9), UInt8),
+    OnceAt SimpleAggregateFunction(min, DateTime64(9)),
+    OnceValue AggregateFunction(argMinIf, String, DateTime64(9), UInt8),
+    UnsetAt SimpleAggregateFunction(max, DateTime64(9)),
+    LastSeen SimpleAggregateFunction(max, DateTime64(9))
+)
+ENGINE = AggregatingMergeTree
+PARTITION BY tuple()
+ORDER BY (OrgId, Kind, Key, Id)
+TTL toDate(LastSeen) + INTERVAL 365 DAY;
+
-- @@ 2168,0
+CREATE MATERIALIZED VIEW IF NOT EXISTS identity_links_events_mv TO identity_links AS
+SELECT
+          OrgId,
+          VisitorId,
+          UserId,
+          min(Timestamp) AS FirstSeen
+        FROM product_events
+        WHERE Source != 'browser' AND VisitorId != '' AND UserId != ''
+        GROUP BY OrgId, VisitorId, UserId;
+
-- @@ 2315,0
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS person_properties_events_mv TO person_properties AS
+SELECT
+          OrgId,
+          if(startsWith(OpKey, '$group_'), 'group', 'user') AS Kind,
+          if(startsWith(OpKey, '$group_'), GroupId, UserId) AS Id,
+          substring(OpKey, position(OpKey, '.') + 1) AS Key,
+          maxIf(Timestamp, replaceOne(substring(OpKey, 2, position(OpKey, '.') - 2), 'group_', '') = 'set') AS SetAt,
+          argMaxIfState(Attributes[OpKey], Timestamp, replaceOne(substring(OpKey, 2, position(OpKey, '.') - 2), 'group_', '') = 'set') AS SetValue,
+          if(countIf(replaceOne(substring(OpKey, 2, position(OpKey, '.') - 2), 'group_', '') = 'set_once') = 0, toDateTime64('2199-12-31 23:59:59', 9, 'UTC'), minIf(Timestamp, replaceOne(substring(OpKey, 2, position(OpKey, '.') - 2), 'group_', '') = 'set_once')) AS OnceAt,
+          argMinIfState(Attributes[OpKey], Timestamp, replaceOne(substring(OpKey, 2, position(OpKey, '.') - 2), 'group_', '') = 'set_once') AS OnceValue,
+          maxIf(Timestamp, replaceOne(substring(OpKey, 2, position(OpKey, '.') - 2), 'group_', '') = 'unset') AS UnsetAt,
+          max(Timestamp) AS LastSeen
+        FROM product_events
+        ARRAY JOIN arrayFilter(k -> (startsWith(k, '$set.') OR startsWith(k, '$set_once.') OR startsWith(k, '$unset.') OR startsWith(k, '$group_set.') OR startsWith(k, '$group_set_once.') OR startsWith(k, '$group_unset.')), mapKeys(Attributes)) AS OpKey
+        WHERE product_events.Kind != 'navigation' AND Source != 'trace' AND if(startsWith(OpKey, '$group_'), GroupId, UserId) != '' AND substring(OpKey, position(OpKey, '.') + 1) != ''
+        GROUP BY OrgId, if(startsWith(OpKey, '$group_'), 'group', 'user'), if(startsWith(OpKey, '$group_'), GroupId, UserId), substring(OpKey, position(OpKey, '.') + 1);
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS person_properties_traces_mv TO person_properties AS
+SELECT
+          OrgId,
+          if(startsWith(OpKey, '$group_'), 'group', 'user') AS Kind,
+          if(startsWith(OpKey, '$group_'), SpanAttributes['maple.product_event.group_id'], SpanAttributes['maple.product_event.user_id']) AS Id,
+          substring(OpKey, position(OpKey, '.') + 1) AS Key,
+          maxIf(Timestamp, replaceOne(substring(OpKey, 2, position(OpKey, '.') - 2), 'group_', '') = 'set') AS SetAt,
+          argMaxIfState(SpanAttributes[concat('maple.product_event.', substring(OpKey, 2))], Timestamp, replaceOne(substring(OpKey, 2, position(OpKey, '.') - 2), 'group_', '') = 'set') AS SetValue,
+          if(countIf(replaceOne(substring(OpKey, 2, position(OpKey, '.') - 2), 'group_', '') = 'set_once') = 0, toDateTime64('2199-12-31 23:59:59', 9, 'UTC'), minIf(Timestamp, replaceOne(substring(OpKey, 2, position(OpKey, '.') - 2), 'group_', '') = 'set_once')) AS OnceAt,
+          argMinIfState(SpanAttributes[concat('maple.product_event.', substring(OpKey, 2))], Timestamp, replaceOne(substring(OpKey, 2, position(OpKey, '.') - 2), 'group_', '') = 'set_once') AS OnceValue,
+          maxIf(Timestamp, replaceOne(substring(OpKey, 2, position(OpKey, '.') - 2), 'group_', '') = 'unset') AS UnsetAt,
+          max(Timestamp) AS LastSeen
+        FROM traces
+        ARRAY JOIN arrayMap(
+          k -> concat('$', substring(k, 21)),
+          arrayFilter(k -> (startsWith(k, 'maple.product_event.set.') OR startsWith(k, 'maple.product_event.set_once.') OR startsWith(k, 'maple.product_event.unset.') OR startsWith(k, 'maple.product_event.group_set.') OR startsWith(k, 'maple.product_event.group_set_once.') OR startsWith(k, 'maple.product_event.group_unset.')), mapKeys(SpanAttributes))
+        ) AS OpKey
+        WHERE SpanAttributes['maple.product_event.name'] != '' AND if(startsWith(OpKey, '$group_'), SpanAttributes['maple.product_event.group_id'], SpanAttributes['maple.product_event.user_id']) != '' AND substring(OpKey, position(OpKey, '.') + 1) != ''
+        GROUP BY OrgId, if(startsWith(OpKey, '$group_'), 'group', 'user'), if(startsWith(OpKey, '$group_'), SpanAttributes['maple.product_event.group_id'], SpanAttributes['maple.product_event.user_id']), substring(OpKey, position(OpKey, '.') + 1);
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS person_properties_traits_mv TO person_properties AS
+SELECT
+          OrgId,
+          Trait.1 AS Kind,
+          if(Trait.1 = 'group', GroupId, UserId) AS Id,
+          Trait.2 AS Key,
+          max(StartTime) AS SetAt,
+          argMaxIfState(Trait.3, StartTime, toUInt8(1)) AS SetValue,
+          toDateTime64('2199-12-31 23:59:59', 9, 'UTC') AS OnceAt,
+          argMinIfState('', StartTime, toUInt8(0)) AS OnceValue,
+          toDateTime64(0, 9, 'UTC') AS UnsetAt,
+          max(ifNull(EndTime, StartTime)) AS LastSeen
+        FROM session_replays
+        ARRAY JOIN arrayConcat(
+          arrayMap((k, v) -> ('user', k, v), mapKeys(UserTraits), mapValues(UserTraits)),
+          [('group', 'name', GroupName)]
+        ) AS Trait
+        WHERE if(Trait.1 = 'group', GroupId, UserId) != '' AND Trait.2 != '' AND (Trait.1 = 'user' OR Trait.3 != '')
+        GROUP BY OrgId, Trait.1, if(Trait.1 = 'group', GroupId, UserId), Trait.2;
-- === v64 ===
-- @@ 2,1
+-- projectRevision: 98ec53c6ddcc55f06026c70c3f5d8a5adf4056211dfde87b1a58bc77f6a8eb1f
-- @@ 19,0
+CREATE TABLE IF NOT EXISTS ai_evaluations (
+    OrgId LowCardinality(String),
+    Timestamp DateTime64(9),
+    TraceId String,
+    SpanId String,
+    Scope LowCardinality(String),
+    SessionId String,
+    ResponseId String,
+    Name LowCardinality(String),
+    ScoreValue Float64,
+    HasScore UInt8,
+    ScoreLabel LowCardinality(String),
+    Verdict LowCardinality(String),
+    Explanation String,
+    ErrorType LowCardinality(String),
+    AnnotatorKind LowCardinality(String),
+    Source LowCardinality(String),
+    EvaluatorId LowCardinality(String),
+    EvaluatorVersion LowCardinality(String),
+    ExperimentId String,
+    Identifier String,
+    JudgeModel LowCardinality(String),
+    ServiceName LowCardinality(String),
+    DeploymentEnv LowCardinality(String),
+    INDEX idx_trace_id TraceId TYPE bloom_filter(0.01) GRANULARITY 1
+)
+ENGINE = MergeTree
+PARTITION BY toDate(Timestamp)
+ORDER BY (OrgId, Name, Timestamp)
+TTL toDate(Timestamp) + INTERVAL 90 DAY;
+
-- @@ 1369,0
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS ai_evaluations_mv TO ai_evaluations AS
+SELECT
+          OrgId,
+          Timestamp,
+          if(LogAttributes['maple_ai.evaluation.target.trace_id'] != '', lower(LogAttributes['maple_ai.evaluation.target.trace_id']), TraceId) AS TraceId,
+          if(LogAttributes['maple_ai.evaluation.target.trace_id'] != '', lower(LogAttributes['maple_ai.evaluation.target.span_id']), SpanId) AS SpanId,
+          if(lower(trimBoth(LogAttributes['maple_ai.evaluation.scope'])) IN ('span', 'trace', 'session'), lower(trimBoth(LogAttributes['maple_ai.evaluation.scope'])), if(LogAttributes['maple_ai.evaluation.target.trace_id'] != '' AND LogAttributes['maple_ai.evaluation.target.span_id'] = '', 'trace', 'span')) AS Scope,
+          LogAttributes['maple_ai.evaluation.session.id'] AS SessionId,
+          LogAttributes['gen_ai.response.id'] AS ResponseId,
+          leftUTF8(LogAttributes['gen_ai.evaluation.name'], 200) AS Name,
+          if(isFinite(toFloat64OrZero(LogAttributes['gen_ai.evaluation.score.value'])) AND isNotNull(toFloat64OrNull(LogAttributes['gen_ai.evaluation.score.value'])), toFloat64OrZero(LogAttributes['gen_ai.evaluation.score.value']), 0) AS ScoreValue,
+          toUInt8(isFinite(toFloat64OrZero(LogAttributes['gen_ai.evaluation.score.value'])) AND isNotNull(toFloat64OrNull(LogAttributes['gen_ai.evaluation.score.value']))) AS HasScore,
+          LogAttributes['gen_ai.evaluation.score.label'] AS ScoreLabel,
+          multiIf(lower(trimBoth(LogAttributes['maple_ai.evaluation.verdict'])) IN ('pass', 'fail'), lower(trimBoth(LogAttributes['maple_ai.evaluation.verdict'])), lower(trimBoth(LogAttributes['gen_ai.evaluation.score.label'])) IN ('pass', 'passed', 'true', 'yes', 'ok', 'correct'), 'pass', lower(trimBoth(LogAttributes['gen_ai.evaluation.score.label'])) IN ('fail', 'failed', 'false', 'no', 'incorrect'), 'fail', '') AS Verdict,
+          leftUTF8(LogAttributes['gen_ai.evaluation.explanation'], 4096) AS Explanation,
+          LogAttributes['error.type'] AS ErrorType,
+          LogAttributes['maple_ai.evaluation.annotator_kind'] AS AnnotatorKind,
+          coalesce(nullIf(LogAttributes['maple_ai.evaluation.source'], ''), 'otel') AS Source,
+          LogAttributes['maple_ai.evaluation.evaluator.id'] AS EvaluatorId,
+          LogAttributes['maple_ai.evaluation.evaluator.version'] AS EvaluatorVersion,
+          LogAttributes['maple_ai.evaluation.experiment.id'] AS ExperimentId,
+          LogAttributes['maple_ai.evaluation.identifier'] AS Identifier,
+          LogAttributes['maple_ai.evaluation.judge.model'] AS JudgeModel,
+          ServiceName,
+          coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv
+        FROM logs
+        WHERE LogAttributes['event.name'] = 'gen_ai.evaluation.result';
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS ai_evaluations_span_events_mv TO ai_evaluations AS
+SELECT
+          OrgId,
+          Timestamp,
+          if(EventAttributes['maple_ai.evaluation.target.trace_id'] != '', lower(EventAttributes['maple_ai.evaluation.target.trace_id']), TraceId) AS TraceId,
+          if(EventAttributes['maple_ai.evaluation.target.trace_id'] != '', lower(EventAttributes['maple_ai.evaluation.target.span_id']), SpanId) AS SpanId,
+          if(lower(trimBoth(EventAttributes['maple_ai.evaluation.scope'])) IN ('span', 'trace', 'session'), lower(trimBoth(EventAttributes['maple_ai.evaluation.scope'])), if(EventAttributes['maple_ai.evaluation.target.trace_id'] != '' AND EventAttributes['maple_ai.evaluation.target.span_id'] = '', 'trace', 'span')) AS Scope,
+          EventAttributes['maple_ai.evaluation.session.id'] AS SessionId,
+          EventAttributes['gen_ai.response.id'] AS ResponseId,
+          leftUTF8(EventAttributes['gen_ai.evaluation.name'], 200) AS Name,
+          if(isFinite(toFloat64OrZero(EventAttributes['gen_ai.evaluation.score.value'])) AND isNotNull(toFloat64OrNull(EventAttributes['gen_ai.evaluation.score.value'])), toFloat64OrZero(EventAttributes['gen_ai.evaluation.score.value']), 0) AS ScoreValue,
+          toUInt8(isFinite(toFloat64OrZero(EventAttributes['gen_ai.evaluation.score.value'])) AND isNotNull(toFloat64OrNull(EventAttributes['gen_ai.evaluation.score.value']))) AS HasScore,
+          EventAttributes['gen_ai.evaluation.score.label'] AS ScoreLabel,
+          multiIf(lower(trimBoth(EventAttributes['maple_ai.evaluation.verdict'])) IN ('pass', 'fail'), lower(trimBoth(EventAttributes['maple_ai.evaluation.verdict'])), lower(trimBoth(EventAttributes['gen_ai.evaluation.score.label'])) IN ('pass', 'passed', 'true', 'yes', 'ok', 'correct'), 'pass', lower(trimBoth(EventAttributes['gen_ai.evaluation.score.label'])) IN ('fail', 'failed', 'false', 'no', 'incorrect'), 'fail', '') AS Verdict,
+          leftUTF8(EventAttributes['gen_ai.evaluation.explanation'], 4096) AS Explanation,
+          EventAttributes['error.type'] AS ErrorType,
+          EventAttributes['maple_ai.evaluation.annotator_kind'] AS AnnotatorKind,
+          coalesce(nullIf(EventAttributes['maple_ai.evaluation.source'], ''), 'otel') AS Source,
+          EventAttributes['maple_ai.evaluation.evaluator.id'] AS EvaluatorId,
+          EventAttributes['maple_ai.evaluation.evaluator.version'] AS EvaluatorVersion,
+          EventAttributes['maple_ai.evaluation.experiment.id'] AS ExperimentId,
+          EventAttributes['maple_ai.evaluation.identifier'] AS Identifier,
+          EventAttributes['maple_ai.evaluation.judge.model'] AS JudgeModel,
+          ServiceName,
+          coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv
+        FROM traces
+        ARRAY JOIN
+          EventsName AS EventName,
+          EventsAttributes AS EventAttributes
+        WHERE has(EventsName, 'gen_ai.evaluation.result')
+          AND EventName = 'gen_ai.evaluation.result';
-- === v65 ===
-- @@ 2,1
+-- projectRevision: 1fb98e33088497ec70fbea01b2d690287f7377b2024cb23c24849f0fcc7e3a9f
-- @@ 1616,0
+          -- A user key holding the default placeholder keeps the default grouping and adds the rest.
+          match(_customFp, '\\{\\{ ?default ?\\}\\}') AS _customExtends,
+          replaceRegexpAll(replaceRegexpAll(_customFp, '\\{\\{ ?default ?\\}\\}', ''), '^[ \\t\\n\\r]+|[ \\t\\n\\r]+$', '') AS _customExtension,
-- @@ 1719,2
+          multiIf(
+            _customExtends AND _customExtension != '',
+            cityHash64(OrgId, ServiceName, _exType, _fpFrames, _msgSig, 'fp5', 'maple.fingerprint', _customExtension),
+            _customFp != '' AND NOT _customExtends,
-- @@ 1725,2
+          multiIf(
+            (_customFp != '' AND NOT _customExtends) OR _spanKeyed,
-- @@ 1728,0
+            _customExtends AND _customExtension != '',
+            cityHash64(OrgId, ServiceName, _exType, _prevFpFrames, _prevMsgSig, 'fp4', 'maple.fingerprint', _customExtension),
-- @@ 1845,0
+          -- A user key holding the default placeholder keeps the default grouping and adds the rest.
+          match(_customFp, '\\{\\{ ?default ?\\}\\}') AS _customExtends,
+          replaceRegexpAll(replaceRegexpAll(_customFp, '\\{\\{ ?default ?\\}\\}', ''), '^[ \\t\\n\\r]+|[ \\t\\n\\r]+$', '') AS _customExtension,
-- @@ 1948,2
+          multiIf(
+            _customExtends AND _customExtension != '',
+            cityHash64(OrgId, ServiceName, _exType, _fpFrames, _msgSig, 'fp5', 'maple.fingerprint', _customExtension),
+            _customFp != '' AND NOT _customExtends,
-- @@ 1954,2
+          multiIf(
+            (_customFp != '' AND NOT _customExtends) OR _spanKeyed,
-- @@ 1957,0
+            _customExtends AND _customExtension != '',
+            cityHash64(OrgId, ServiceName, _exType, _prevFpFrames, _prevMsgSig, 'fp4', 'maple.fingerprint', _customExtension),
-- @@ 2074,0
+          -- A user key holding the default placeholder keeps the default grouping and adds the rest.
+          match(_customFp, '\\{\\{ ?default ?\\}\\}') AS _customExtends,
+          replaceRegexpAll(replaceRegexpAll(_customFp, '\\{\\{ ?default ?\\}\\}', ''), '^[ \\t\\n\\r]+|[ \\t\\n\\r]+$', '') AS _customExtension,
-- @@ 2177,2
+          multiIf(
+            _customExtends AND _customExtension != '',
+            cityHash64(OrgId, ServiceName, _exType, _fpFrames, _msgSig, 'fp5', 'maple.fingerprint', _customExtension),
+            _customFp != '' AND NOT _customExtends,
-- @@ 2183,2
+          multiIf(
+            (_customFp != '' AND NOT _customExtends) OR _spanKeyed,
-- @@ 2186,0
+            _customExtends AND _customExtension != '',
+            cityHash64(OrgId, ServiceName, _exType, _prevFpFrames, _prevMsgSig, 'fp4', 'maple.fingerprint', _customExtension),
-- === v66 ===
-- @@ 2,1
+-- projectRevision: 0f628a9dba1f9ff10ecde080018ed6993b30a86f41df9ea690a298dbfd059b8d
-- @@ 1044,1
+    SpanCount SimpleAggregateFunction(sum, UInt64),
+    ScopeNames SimpleAggregateFunction(groupUniqArrayArray, Array(String)),
+    TelemetrySdkName SimpleAggregateFunction(max, String),
+    TelemetrySdkLanguage SimpleAggregateFunction(max, String),
+    OsName SimpleAggregateFunction(max, String),
+    ClassifiedSpanCount SimpleAggregateFunction(sum, UInt64),
+    ServerSpanCount SimpleAggregateFunction(sum, UInt64),
+    ConsumerSpanCount SimpleAggregateFunction(sum, UInt64),
+    RootSpanCount SimpleAggregateFunction(sum, UInt64)
-- @@ 2949,1
+          count() AS SpanCount,
+          -- Scope names are code-defined, not data; 32 per insert bounds a pathological one (the read caps again).
+          groupUniqArray(32)(ScopeName) AS ScopeNames,
+          max(ResourceAttributes['telemetry.sdk.name']) AS TelemetrySdkName,
+          max(ResourceAttributes['telemetry.sdk.language']) AS TelemetrySdkLanguage,
+          max(ResourceAttributes['os.name']) AS OsName,
+          count() AS ClassifiedSpanCount,
+          countIf(SpanKind = 'Server') AS ServerSpanCount,
+          countIf(SpanKind = 'Consumer') AS ConsumerSpanCount,
+          countIf(ParentSpanId = '') AS RootSpanCount
-- === v67 ===
-- @@ 2,1
+-- projectRevision: 064cf1cd00063504b378ff6916e0eab7f90860267264dc6f9bd5f5b70f48d943
-- @@ 409,0
+    RetentionDays UInt16 DEFAULT 30,
-- @@ 491,1
+    AggregationTemporality Int32,
+    RetentionDays UInt16 DEFAULT 90
-- @@ 519,1
+    ExemplarsFilteredAttributes Array(Map(LowCardinality(String), String)),
+    RetentionDays UInt16 DEFAULT 90
-- @@ 553,1
+    AggregationTemporality Int32,
+    RetentionDays UInt16 DEFAULT 90
-- @@ 583,1
+    IsMonotonic Bool,
+    RetentionDays UInt16 DEFAULT 90
-- @@ 655,0
+    RetentionDays UInt16 DEFAULT 14,
-- @@ 1121,0
+    RetentionDays UInt16 DEFAULT 30,
-- @@ 1137,1
+    IsCheckpoint UInt8 DEFAULT 0,
+    RetentionDays UInt16 DEFAULT 30
-- @@ 1183,1
+    LastActivityAt Nullable(DateTime64(9)),
+    RetentionDays UInt16 DEFAULT 30
-- @@ 1306,0
+    RetentionDays UInt16 DEFAULT 30,
-- === v68 ===
-- @@ 2,1
+-- projectRevision: c5a06a9e67d8a7b8e548b521f43d7ab74bae1754fad236b0266a02f68f85cd5f
-- @@ 1432,1
+          multiIf(lower(trimBoth(LogAttributes['maple_ai.evaluation.verdict'])) IN ('pass', 'fail'), lower(trimBoth(LogAttributes['maple_ai.evaluation.verdict'])), lower(trimBoth(LogAttributes['gen_ai.evaluation.score.label'])) IN ('pass', 'passed', 'true', 'yes', 'ok', 'correct'), 'pass', lower(trimBoth(LogAttributes['gen_ai.evaluation.score.label'])) IN ('fail', 'failed', 'false', 'no', 'incorrect'), 'fail', lower(trimBoth(LogAttributes['gen_ai.evaluation.score.value'])) = 'true' OR (lower(trimBoth(LogAttributes['maple_ai.evaluation.score.type'])) = 'boolean' AND isFinite(toFloat64OrZero(LogAttributes['gen_ai.evaluation.score.value'])) AND isNotNull(toFloat64OrNull(LogAttributes['gen_ai.evaluation.score.value'])) AND toFloat64OrZero(LogAttributes['gen_ai.evaluation.score.value']) = 1), 'pass', lower(trimBoth(LogAttributes['gen_ai.evaluation.score.value'])) = 'false' OR (lower(trimBoth(LogAttributes['maple_ai.evaluation.score.type'])) = 'boolean' AND isFinite(toFloat64OrZero(LogAttributes['gen_ai.evaluation.score.value'])) AND isNotNull(toFloat64OrNull(LogAttributes['gen_ai.evaluation.score.value'])) AND toFloat64OrZero(LogAttributes['gen_ai.evaluation.score.value']) = 0), 'fail', '') AS Verdict,
-- @@ 1450,1
+          EventTimestamp AS Timestamp,
-- @@ 1460,1
+          multiIf(lower(trimBoth(EventAttributes['maple_ai.evaluation.verdict'])) IN ('pass', 'fail'), lower(trimBoth(EventAttributes['maple_ai.evaluation.verdict'])), lower(trimBoth(EventAttributes['gen_ai.evaluation.score.label'])) IN ('pass', 'passed', 'true', 'yes', 'ok', 'correct'), 'pass', lower(trimBoth(EventAttributes['gen_ai.evaluation.score.label'])) IN ('fail', 'failed', 'false', 'no', 'incorrect'), 'fail', lower(trimBoth(EventAttributes['gen_ai.evaluation.score.value'])) = 'true' OR (lower(trimBoth(EventAttributes['maple_ai.evaluation.score.type'])) = 'boolean' AND isFinite(toFloat64OrZero(EventAttributes['gen_ai.evaluation.score.value'])) AND isNotNull(toFloat64OrNull(EventAttributes['gen_ai.evaluation.score.value'])) AND toFloat64OrZero(EventAttributes['gen_ai.evaluation.score.value']) = 1), 'pass', lower(trimBoth(EventAttributes['gen_ai.evaluation.score.value'])) = 'false' OR (lower(trimBoth(EventAttributes['maple_ai.evaluation.score.type'])) = 'boolean' AND isFinite(toFloat64OrZero(EventAttributes['gen_ai.evaluation.score.value'])) AND isNotNull(toFloat64OrNull(EventAttributes['gen_ai.evaluation.score.value'])) AND toFloat64OrZero(EventAttributes['gen_ai.evaluation.score.value']) = 0), 'fail', '') AS Verdict,
-- @@ 1475,1
+          EventsAttributes AS EventAttributes,
+          EventsTimestamp AS EventTimestamp
-- === v69 ===
-- @@ 2,1
+-- projectRevision: b08e085c41cdd8b342d3ee0e4b9466477f76a17fc978d4c5aeb9eeb78ce5d390
-- @@ 12,1
+    HttpStatus UInt16,
+    RetentionDays UInt16 DEFAULT 30
-- @@ 80,1
+    ErrorFingerprint UInt64,
+    RetentionDays UInt16 DEFAULT 30
-- @@ 630,0
+    RetentionDays UInt16 DEFAULT 365,
-- @@ 680,1
+    UserAgent String,
+    RetentionDays UInt16 DEFAULT 30
-- @@ 775,1
+    DeploymentEnv LowCardinality(String),
+    RetentionDays UInt16 DEFAULT 30
-- @@ 891,1
+    DeploymentEnv LowCardinality(String),
+    RetentionDays UInt16 DEFAULT 30
-- @@ 1027,0
+    RetentionDays UInt16 DEFAULT 30,
-- @@ 1128,0
+    EventsRetentionDays UInt16 DEFAULT 365,
-- @@ 1243,1
+    DurationQuantiles AggregateFunction(quantilesTDigest(0.5, 0.95), UInt64),
+    RetentionDays UInt16 DEFAULT 30
-- @@ 1247,2
+PRIMARY KEY (OrgId, Hour, ServiceName, SpanName, HttpMethod, HttpStatusCode, DeploymentEnv, ServiceNamespace, HasError)
+ORDER BY (OrgId, Hour, ServiceName, SpanName, HttpMethod, HttpStatusCode, DeploymentEnv, ServiceNamespace, HasError, RetentionDays)
+TTL toDate(Hour) + toIntervalDay(least(RetentionDays, 30));
-- @@ 1256,1
+    MaxTimestamp SimpleAggregateFunction(max, DateTime64(9)),
+    RetentionDays UInt16 DEFAULT 30
-- @@ 1260,1
+PRIMARY KEY (OrgId, TraceId, ServiceName, Bucket)
+ORDER BY (OrgId, TraceId, ServiceName, Bucket, RetentionDays)
-- @@ 1279,0
+    RetentionDays UInt16 DEFAULT 30,
-- @@ 1316,0
+    EventsRetentionDays UInt16 DEFAULT 365,
-- @@ 1413,1
+          toUInt16OrZero(coalesce(nullIf(SpanAttributes['http.response.status_code'], ''), nullIf(SpanAttributes['http.status_code'], ''), '')) AS HttpStatus,
+          RetentionDays
-- @@ 1511,1
+          if(SpanAttributes['maple_ai.error'] = '1', cityHash64(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(leftUTF8(coalesce(nullIf(SpanAttributes['maple_ai.tool.error_result'], ''), leftUTF8(StatusMessage, 400)), 400), '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '\'[^\' ]*/[^\' ]*\'|\'[^\' ]{25,}\'', '\'#\''), '"[^" ]*/[^" ]*"|"[^" ]{25,}"', '"#"'), '`[^` ]*/[^` ]*`|`[^` ]{25,}`', '`#`'), '[0-9a-fA-F-]{6,}|[0-9]+', '#')), 0) AS ErrorFingerprint,
+          RetentionDays
-- @@ 2549,1
+          '' AS SpanId,
+          EventsRetentionDays AS RetentionDays
-- @@ 2593,1
+  SpanId,
+  EventsRetentionDays AS RetentionDays
-- @@ 2609,1
+          leftUTF8(coalesce(nullIf(SpanAttributes['user_agent.original'], ''), nullIf(SpanAttributes['http.user_agent'], ''), ''), 256) AS UserAgent,
+          RetentionDays
-- @@ 2700,1
+          coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv,
+          RetentionDays
-- @@ 2820,1
+          coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv,
+          RetentionDays
-- @@ 2947,1
+          toUInt8(ParentSpanId = '') AS IsRoot,
+          RetentionDays
-- @@ 3279,1
+          quantilesTDigestState(0.5, 0.95)(Duration) AS DurationQuantiles,
+          RetentionDays
-- @@ 3281,1
+        GROUP BY OrgId, Hour, ServiceName, SpanName, HttpMethod, HttpStatusCode, DeploymentEnv, ServiceNamespace, HasError, RetentionDays;
-- @@ 3290,1
+          max(Timestamp) AS MaxTimestamp,
+          RetentionDays
-- @@ 3292,1
+        GROUP BY OrgId, TraceId, ServiceName, Bucket, RetentionDays;
-- @@ 3323,1
+          ResourceAttributes['service.namespace'] AS ServiceNamespace,
+          RetentionDays
-- === v70 ===
-- @@ 2,1
+-- projectRevision: e787bac7d45261ed164583769fe9eea4dace8f5c60c621fabe6e7d08fbfc0eb9
-- @@ 393,0
+CREATE TABLE IF NOT EXISTS infra_metrics_hourly (
+    OrgId LowCardinality(String),
+    MetricType LowCardinality(String),
+    MetricName LowCardinality(String),
+    Hour DateTime,
+    Resource Map(LowCardinality(String), String),
+    Point Map(LowCardinality(String), String),
+    Total SimpleAggregateFunction(sum, Float64),
+    Samples SimpleAggregateFunction(sum, UInt64),
+    Peak SimpleAggregateFunction(max, Float64),
+    Floor SimpleAggregateFunction(min, Float64),
+    PositiveTotal SimpleAggregateFunction(sum, Float64),
+    PositiveSamples SimpleAggregateFunction(sum, UInt64),
+    PositiveFloor SimpleAggregateFunction(min, Float64),
+    FirstSeen SimpleAggregateFunction(min, DateTime64(9)),
+    LastSeen SimpleAggregateFunction(max, DateTime64(9)),
+    Earliest AggregateFunction(argMin, Float64, DateTime64(9)),
+    Latest AggregateFunction(argMax, Float64, DateTime64(9)),
+    PeakAt AggregateFunction(argMax, DateTime64(9), Float64),
+    RetentionDays UInt16 DEFAULT 90
+)
+ENGINE = AggregatingMergeTree
+PARTITION BY toDate(Hour)
+ORDER BY (OrgId, MetricName, Hour, MetricType, Resource, Point, RetentionDays)
+TTL toDate(Hour) + INTERVAL 90 DAY;
+
-- @@ 2350,0
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS infra_metrics_hourly_gauge_mv TO infra_metrics_hourly AS
+SELECT
+          OrgId,
+          'gauge' AS MetricType,
+          MetricName,
+          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
+          mapFilter((k, v) -> has(['host.name', 'host.arch', 'os.type', 'cloud.provider', 'cloud.region', 'maple_source_id', 'deployment.environment', 'deployment.environment.name', 'k8s.cluster.name', 'k8s.namespace.name', 'k8s.node.name', 'k8s.node.uid', 'k8s.pod.name', 'k8s.pod.uid', 'k8s.pod.qos_class', 'k8s.pod.start_time', 'k8s.deployment.name', 'k8s.statefulset.name', 'k8s.daemonset.name', 'k8s.job.name', 'k8s.container.name', 'k8s.container.status.last_terminated_reason', 'eks.amazonaws.com/compute-type', 'container.id', 'container.name', 'container.image.name', 'container.runtime', 'container.runtime.name', 'compose.project', 'compose.service'], k), ResourceAttributes) AS Resource,
+          mapFilter((k, v) -> has(['state', 'system.filesystem.state', 'mountpoint', 'system.filesystem.mountpoint', 'type', 'system.filesystem.type', 'device', 'system.device'], k), Attributes) AS Point,
+          sum(Value) AS Total,
+          count() AS Samples,
+          max(Value) AS Peak,
+          min(Value) AS Floor,
+          sumIf(Value, Value > 0) AS PositiveTotal,
+          countIf(Value > 0) AS PositiveSamples,
+          min(if(Value > 0, Value, inf)) AS PositiveFloor,
+          min(TimeUnix) AS FirstSeen,
+          max(TimeUnix) AS LastSeen,
+          argMinState(Value, TimeUnix) AS Earliest,
+          argMaxState(Value, TimeUnix) AS Latest,
+          argMaxState(TimeUnix, Value * 4294967296 - toUnixTimestamp(TimeUnix)) AS PeakAt,
+          RetentionDays
+        FROM metrics_gauge
+        WHERE MetricName IN ('system.cpu.utilization', 'system.cpu.load_average.15m', 'system.cpu.logical.count', 'system.memory.utilization', 'system.memory.usage', 'system.filesystem.utilization', 'system.filesystem.usage', 'k8s.pod.cpu.usage', 'k8s.pod.cpu_limit_utilization', 'k8s.pod.cpu_request_utilization', 'k8s.pod.memory_limit_utilization', 'k8s.pod.memory_request_utilization', 'k8s.pod.memory.usage', 'k8s.node.cpu.usage', 'k8s.node.uptime', 'k8s.node.memory.working_set', 'k8s.node.allocatable_cpu', 'k8s.node.allocatable_memory', 'k8s.container.restarts', 'k8s.deployment.desired', 'k8s.deployment.available', 'k8s.statefulset.desired_pods', 'k8s.statefulset.ready_pods', 'k8s.daemonset.desired_scheduled_nodes', 'k8s.daemonset.ready_nodes', 'k8s.job.desired_successful_pods', 'k8s.job.successful_pods', 'k8s.job.failed_pods', 'container.cpu.utilization', 'container.memory.percent', 'container.uptime', 'container.cpu.limit', 'container.memory.usage.total', 'container.memory.usage.limit', 'container.restarts', 'container.pids.count')
+        GROUP BY OrgId, MetricType, MetricName, Hour, Resource, Point, RetentionDays;
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS infra_metrics_hourly_sum_mv TO infra_metrics_hourly AS
+SELECT
+          OrgId,
+          'sum' AS MetricType,
+          MetricName,
+          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
+          mapFilter((k, v) -> has(['host.name', 'host.arch', 'os.type', 'cloud.provider', 'cloud.region', 'maple_source_id', 'deployment.environment', 'deployment.environment.name', 'k8s.cluster.name', 'k8s.namespace.name', 'k8s.node.name', 'k8s.node.uid', 'k8s.pod.name', 'k8s.pod.uid', 'k8s.pod.qos_class', 'k8s.pod.start_time', 'k8s.deployment.name', 'k8s.statefulset.name', 'k8s.daemonset.name', 'k8s.job.name', 'k8s.container.name', 'k8s.container.status.last_terminated_reason', 'eks.amazonaws.com/compute-type', 'container.id', 'container.name', 'container.image.name', 'container.runtime', 'container.runtime.name', 'compose.project', 'compose.service'], k), ResourceAttributes) AS Resource,
+          mapFilter((k, v) -> has(['state', 'system.filesystem.state', 'mountpoint', 'system.filesystem.mountpoint', 'type', 'system.filesystem.type', 'device', 'system.device'], k), Attributes) AS Point,
+          sum(Value) AS Total,
+          count() AS Samples,
+          max(Value) AS Peak,
+          min(Value) AS Floor,
+          sumIf(Value, Value > 0) AS PositiveTotal,
+          countIf(Value > 0) AS PositiveSamples,
+          min(if(Value > 0, Value, inf)) AS PositiveFloor,
+          min(TimeUnix) AS FirstSeen,
+          max(TimeUnix) AS LastSeen,
+          argMinState(Value, TimeUnix) AS Earliest,
+          argMaxState(Value, TimeUnix) AS Latest,
+          argMaxState(TimeUnix, Value * 4294967296 - toUnixTimestamp(TimeUnix)) AS PeakAt,
+          RetentionDays
+        FROM metrics_sum
+        WHERE MetricName IN ('system.cpu.utilization', 'system.cpu.load_average.15m', 'system.cpu.logical.count', 'system.memory.utilization', 'system.memory.usage', 'system.filesystem.utilization', 'system.filesystem.usage', 'k8s.pod.cpu.usage', 'k8s.pod.cpu_limit_utilization', 'k8s.pod.cpu_request_utilization', 'k8s.pod.memory_limit_utilization', 'k8s.pod.memory_request_utilization', 'k8s.pod.memory.usage', 'k8s.node.cpu.usage', 'k8s.node.uptime', 'k8s.node.memory.working_set', 'k8s.node.allocatable_cpu', 'k8s.node.allocatable_memory', 'k8s.container.restarts', 'k8s.deployment.desired', 'k8s.deployment.available', 'k8s.statefulset.desired_pods', 'k8s.statefulset.ready_pods', 'k8s.daemonset.desired_scheduled_nodes', 'k8s.daemonset.ready_nodes', 'k8s.job.desired_successful_pods', 'k8s.job.successful_pods', 'k8s.job.failed_pods', 'container.cpu.utilization', 'container.memory.percent', 'container.uptime', 'container.cpu.limit', 'container.memory.usage.total', 'container.memory.usage.limit', 'container.restarts', 'container.pids.count')
+        GROUP BY OrgId, MetricType, MetricName, Hour, Resource, Point, RetentionDays;
-- === v71 ===
-- @@ 2,1
+-- projectRevision: 12331d801808515bb90602306dfd682516201a9be935f22fa028b3e1f7c027ce
-- @@ 1394,0
+CREATE TABLE IF NOT EXISTS user_active_days (
+    OrgId LowCardinality(String),
+    Origin LowCardinality(String),
+    ServiceNamespace LowCardinality(String),
+    ServiceName LowCardinality(String),
+    Month DateTime,
+    Bucket UInt16,
+    UserId String,
+    Days SimpleAggregateFunction(groupBitOr, UInt32)
+)
+ENGINE = AggregatingMergeTree
+PARTITION BY toYYYYMM(Month)
+ORDER BY (OrgId, Month, Origin, ServiceNamespace, ServiceName, Bucket, UserId)
+TTL toDate(Month) + INTERVAL 400 DAY;
+
-- @@ 3508,0
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS user_active_days_events_mv TO user_active_days AS
+SELECT
+          OrgId,
+          'events' AS Origin,
+          '' AS ServiceNamespace,
+          ServiceName,
+          toDateTime(toStartOfMonth(toDate(Timestamp, 'UTC')), 'UTC') AS Month,
+          toUInt16(cityHash64(UserId) % 1024) AS Bucket,
+          UserId,
+          groupBitOr(bitShiftLeft(toUInt32(1), toDayOfMonth(toDate(Timestamp, 'UTC')) - 1)) AS Days
+        FROM product_events
+        WHERE UserId != ''
+        GROUP BY OrgId, Origin, ServiceNamespace, ServiceName, Month, Bucket, UserId;
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS user_active_days_telemetry_mv TO user_active_days AS
+SELECT
+          OrgId,
+          'telemetry' AS Origin,
+          ServiceNamespace,
+          ServiceName,
+          toDateTime(toStartOfMonth(toDate(Day, 'UTC')), 'UTC') AS Month,
+          toUInt16(cityHash64(UserId) % 1024) AS Bucket,
+          UserId,
+          groupBitOr(bitShiftLeft(toUInt32(1), toDayOfMonth(toDate(Day, 'UTC')) - 1)) AS Days
+        FROM user_activity_daily
+        WHERE UserId != ''
+        GROUP BY OrgId, Origin, ServiceNamespace, ServiceName, Month, Bucket, UserId;
-- === v72 ===
-- @@ 2,1
+-- projectRevision: 2c3482839b101a4a334130604d3b2a8345fa2cb6b4ea5023800cb1c98e7caff6
-- @@ 2399,1
+          mapFilter((k, v) -> has(['cpu.mode', 'system.cpu.state', 'state', 'system.memory.state', 'system.filesystem.state', 'system.filesystem.mountpoint', 'mountpoint', 'system.filesystem.type', 'type', 'system.device.name', 'system.device', 'device'], k), Attributes) AS Point,
-- @@ 2424,1
+          mapFilter((k, v) -> has(['cpu.mode', 'system.cpu.state', 'state', 'system.memory.state', 'system.filesystem.state', 'system.filesystem.mountpoint', 'mountpoint', 'system.filesystem.type', 'type', 'system.device.name', 'system.device', 'device'], k), Attributes) AS Point,
-- === v73 ===
-- @@ 2,1
+-- projectRevision: 79c71cdf091681563a15bc9e0a8de672af0a35b0674935d3da223cc7a228e217
-- @@ 2414,1
+        WHERE MetricName IN ('system.cpu.utilization', 'system.cpu.load_average.15m', 'system.cpu.logical.count', 'system.memory.utilization', 'system.memory.usage', 'system.filesystem.utilization', 'system.filesystem.usage', 'k8s.pod.cpu.usage', 'k8s.pod.cpu_limit_utilization', 'k8s.pod.cpu.limit.utilization', 'k8s.pod.cpu_request_utilization', 'k8s.pod.cpu.request.utilization', 'k8s.pod.memory_limit_utilization', 'k8s.pod.memory_request_utilization', 'k8s.pod.memory.limit.utilization', 'k8s.pod.memory.request.utilization', 'k8s.pod.memory.usage', 'k8s.pod.memory.working_set', 'k8s.node.cpu.usage', 'k8s.node.uptime', 'k8s.node.memory.working_set', 'k8s.node.allocatable_cpu', 'k8s.node.cpu.allocatable', 'k8s.node.allocatable.cpu', 'k8s.node.allocatable_memory', 'k8s.node.memory.allocatable', 'k8s.node.allocatable.memory', 'k8s.container.restarts', 'k8s.container.restart.count', 'k8s.container.restart_count', 'k8s.deployment.desired', 'k8s.deployment.pod.desired', 'k8s.deployment.desired_pods', 'k8s.deployment.available', 'k8s.deployment.pod.available', 'k8s.deployment.available_pods', 'k8s.statefulset.desired_pods', 'k8s.statefulset.pod.desired', 'k8s.statefulset.ready_pods', 'k8s.statefulset.pod.ready', 'k8s.daemonset.desired_scheduled_nodes', 'k8s.daemonset.node.desired_scheduled', 'k8s.daemonset.ready_nodes', 'k8s.daemonset.node.ready', 'k8s.job.desired_successful_pods', 'k8s.job.pod.desired_successful', 'k8s.job.successful_pods', 'k8s.job.pod.successful', 'k8s.job.failed_pods', 'k8s.job.pod.failed', 'container.cpu.utilization', 'container.memory.percent', 'container.uptime', 'container.cpu.limit', 'container.memory.usage.total', 'container.memory.usage.limit', 'container.restarts', 'container.pids.count')
-- @@ 2439,1
+        WHERE MetricName IN ('system.cpu.utilization', 'system.cpu.load_average.15m', 'system.cpu.logical.count', 'system.memory.utilization', 'system.memory.usage', 'system.filesystem.utilization', 'system.filesystem.usage', 'k8s.pod.cpu.usage', 'k8s.pod.cpu_limit_utilization', 'k8s.pod.cpu.limit.utilization', 'k8s.pod.cpu_request_utilization', 'k8s.pod.cpu.request.utilization', 'k8s.pod.memory_limit_utilization', 'k8s.pod.memory_request_utilization', 'k8s.pod.memory.limit.utilization', 'k8s.pod.memory.request.utilization', 'k8s.pod.memory.usage', 'k8s.pod.memory.working_set', 'k8s.node.cpu.usage', 'k8s.node.uptime', 'k8s.node.memory.working_set', 'k8s.node.allocatable_cpu', 'k8s.node.cpu.allocatable', 'k8s.node.allocatable.cpu', 'k8s.node.allocatable_memory', 'k8s.node.memory.allocatable', 'k8s.node.allocatable.memory', 'k8s.container.restarts', 'k8s.container.restart.count', 'k8s.container.restart_count', 'k8s.deployment.desired', 'k8s.deployment.pod.desired', 'k8s.deployment.desired_pods', 'k8s.deployment.available', 'k8s.deployment.pod.available', 'k8s.deployment.available_pods', 'k8s.statefulset.desired_pods', 'k8s.statefulset.pod.desired', 'k8s.statefulset.ready_pods', 'k8s.statefulset.pod.ready', 'k8s.daemonset.desired_scheduled_nodes', 'k8s.daemonset.node.desired_scheduled', 'k8s.daemonset.ready_nodes', 'k8s.daemonset.node.ready', 'k8s.job.desired_successful_pods', 'k8s.job.pod.desired_successful', 'k8s.job.successful_pods', 'k8s.job.pod.successful', 'k8s.job.failed_pods', 'k8s.job.pod.failed', 'container.cpu.utilization', 'container.memory.percent', 'container.uptime', 'container.cpu.limit', 'container.memory.usage.total', 'container.memory.usage.limit', 'container.restarts', 'container.pids.count')
-- === v74 ===
-- @@ 2,1
+-- projectRevision: 7c27e1f9b5673e1d41c4c0fb3a1e584ed4e8fcc4d8d210b62deb91ff54e01963
-- @@ 1248,0
+CREATE TABLE IF NOT EXISTS span_links (
+    OrgId LowCardinality(String),
+    LinkedTraceId String,
+    LinkedSpanId String,
+    Timestamp DateTime64(9),
+    TraceId String,
+    SpanId String,
+    ServiceName LowCardinality(String),
+    SpanName LowCardinality(String),
+    SpanKind LowCardinality(String),
+    RetentionDays UInt16 DEFAULT 30
+)
+ENGINE = MergeTree
+PARTITION BY toDate(Timestamp)
+ORDER BY (OrgId, LinkedTraceId, LinkedSpanId, Timestamp)
+TTL toDate(Timestamp) + INTERVAL 30 DAY;
+
-- @@ 1293,1
+    RetentionDays UInt16 DEFAULT 30,
+    SpanCount SimpleAggregateFunction(sum, UInt64),
+    HasRoot SimpleAggregateFunction(max, UInt8),
+    AllSpansCounted SimpleAggregateFunction(min, UInt8)
-- @@ 3356,0
+CREATE MATERIALIZED VIEW IF NOT EXISTS span_links_mv TO span_links AS
+SELECT
+          OrgId,
+          tupleElement(Link, 1) AS LinkedTraceId,
+          tupleElement(Link, 2) AS LinkedSpanId,
+          Timestamp,
+          TraceId,
+          SpanId,
+          ServiceName,
+          SpanName,
+          SpanKind,
+          RetentionDays
+        FROM traces
+        ARRAY JOIN arraySlice(arrayZip(LinksTraceId, arrayResize(LinksSpanId, length(LinksTraceId))), 1, 128) AS Link
+        WHERE notEmpty(LinksTraceId)
+          AND tupleElement(Link, 1) != '';
+
-- @@ 3405,1
+          RetentionDays,
+          count() AS SpanCount,
+          max(ParentSpanId = '') AS HasRoot,
+          toUInt8(1) AS AllSpansCounted
-- === v75 ===
-- @@ 2,1
+-- projectRevision: cf949f5252fa026606311d70a53fbdf42d12132d460f66f98dba03742cf42439
-- @@ 2776,2
+            (coalesce(nullIf(SpanAttributes['messaging.destination.name'], ''), SpanAttributes['messaging.destination']) != '' OR SpanAttributes['messaging.system'] != ''), 'messaging',
+            (SpanAttributes['rpc.service'] != '' OR coalesce(nullIf(SpanAttributes['rpc.system.name'], ''), SpanAttributes['rpc.system']) != ''), 'rpc',
-- @@ 2781,2
+            (coalesce(nullIf(SpanAttributes['messaging.destination.name'], ''), SpanAttributes['messaging.destination']) != '' OR SpanAttributes['messaging.system'] != ''), SpanAttributes['messaging.system'],
+            (SpanAttributes['rpc.service'] != '' OR coalesce(nullIf(SpanAttributes['rpc.system.name'], ''), SpanAttributes['rpc.system']) != ''), transform(coalesce(nullIf(SpanAttributes['rpc.system.name'], ''), SpanAttributes['rpc.system']), ['apache_dubbo', 'connect_rpc'], ['dubbo', 'connectrpc']),
-- @@ 2786,1
+            (coalesce(nullIf(SpanAttributes['messaging.destination.name'], ''), SpanAttributes['messaging.destination']) != '' OR SpanAttributes['messaging.system'] != ''),
-- @@ 2788,7
+            (SpanAttributes['rpc.service'] != '' OR coalesce(nullIf(SpanAttributes['rpc.system.name'], ''), SpanAttributes['rpc.system']) != ''),
+              multiIf(
+                SpanAttributes['rpc.service'] != '', SpanAttributes['rpc.service'],
+                if(lower(coalesce(nullIf(SpanAttributes['rpc.system.name'], ''), SpanAttributes['rpc.system'])) = 'jsonrpc', '', extract(SpanAttributes['rpc.method'], '^/?(.+)/[^/]*$')) != '', if(lower(coalesce(nullIf(SpanAttributes['rpc.system.name'], ''), SpanAttributes['rpc.system'])) = 'jsonrpc', '', extract(SpanAttributes['rpc.method'], '^/?(.+)/[^/]*$')),
+                transform(coalesce(nullIf(SpanAttributes['rpc.system.name'], ''), SpanAttributes['rpc.system']), ['apache_dubbo', 'connect_rpc'], ['dubbo', 'connectrpc'])),
+            multiIf(
+              SpanAttributes['server.address'] != '', SpanAttributes['server.address'],
+              SpanAttributes['net.peer.name'] != '', SpanAttributes['net.peer.name'],
+              replaceRegexpOne(SpanAttributes['http.host'], '^(?:[^@]*@)?(?:\\[([^\\]]*)\\]|([^:\\[\\]]*))(?::[0-9]*)?$', '\\1\\2') != '', replaceRegexpOne(SpanAttributes['http.host'], '^(?:[^@]*@)?(?:\\[([^\\]]*)\\]|([^:\\[\\]]*))(?::[0-9]*)?$', '\\1\\2'),
+              replaceRegexpOne(extract(SpanAttributes['url.full'], '^[a-zA-Z][a-zA-Z0-9+.-]*://([^/?#]*)'), '^(?:[^@]*@)?(?:\\[([^\\]]*)\\]|([^:\\[\\]]*))(?::[0-9]*)?$', '\\1\\2') != '', replaceRegexpOne(extract(SpanAttributes['url.full'], '^[a-zA-Z][a-zA-Z0-9+.-]*://([^/?#]*)'), '^(?:[^@]*@)?(?:\\[([^\\]]*)\\]|([^:\\[\\]]*))(?::[0-9]*)?$', '\\1\\2'),
+              replaceRegexpOne(extract(SpanAttributes['http.url'], '^[a-zA-Z][a-zA-Z0-9+.-]*://([^/?#]*)'), '^(?:[^@]*@)?(?:\\[([^\\]]*)\\]|([^:\\[\\]]*))(?::[0-9]*)?$', '\\1\\2') != '', replaceRegexpOne(extract(SpanAttributes['http.url'], '^[a-zA-Z][a-zA-Z0-9+.-]*://([^/?#]*)'), '^(?:[^@]*@)?(?:\\[([^\\]]*)\\]|([^:\\[\\]]*))(?::[0-9]*)?$', '\\1\\2'),
+              replaceRegexpOne(SpanAttributes['url.authority'], '^(?:[^@]*@)?(?:\\[([^\\]]*)\\]|([^:\\[\\]]*))(?::[0-9]*)?$', '\\1\\2') != '', replaceRegexpOne(SpanAttributes['url.authority'], '^(?:[^@]*@)?(?:\\[([^\\]]*)\\]|([^:\\[\\]]*))(?::[0-9]*)?$', '\\1\\2'),
+              trimBoth(SpanAttributes['peer.service']))
-- @@ 2809,0
+            OR SpanAttributes['net.peer.name'] != ''
-- @@ 2810,0
+            OR SpanAttributes['url.full'] != ''
+            OR SpanAttributes['http.url'] != ''
-- @@ 2811,1
+            OR SpanAttributes['peer.service'] != ''
-- @@ 2814,0
+            OR SpanAttributes['rpc.system.name'] != ''
-- @@ 2815,0
+            OR coalesce(nullIf(SpanAttributes['messaging.destination.name'], ''), SpanAttributes['messaging.destination']) != ''
-- @@ 2841,1
+          transform(lower(coalesce(nullIf(SpanAttributes['db.system.name'], ''), SpanAttributes['db.system'])), ['postgres', 'mssql', 'sqlserver', 'oracle', 'db2', 'informix', 'netezza', 'hanadb', 'maxdb', 'dynamodb', 'redshift', 'cosmosdb', 'spanner', 'intersystems_cache', 'adabas', 'ingres', 'firebird', 'h2'], ['postgresql', 'microsoft.sql_server', 'microsoft.sql_server', 'oracle.db', 'ibm.db2', 'ibm.informix', 'ibm.netezza', 'sap.hana', 'sap.maxdb', 'aws.dynamodb', 'aws.redshift', 'azure.cosmosdb', 'gcp.spanner', 'intersystems.cache', 'softwareag.adabas', 'actian.ingres', 'firebirdsql', 'h2database']) AS DbSystem,
-- @@ 2863,1
+          transform(lower(coalesce(nullIf(SpanAttributes['db.system.name'], ''), SpanAttributes['db.system'])), ['postgres', 'mssql', 'sqlserver', 'oracle', 'db2', 'informix', 'netezza', 'hanadb', 'maxdb', 'dynamodb', 'redshift', 'cosmosdb', 'spanner', 'intersystems_cache', 'adabas', 'ingres', 'firebird', 'h2'], ['postgresql', 'microsoft.sql_server', 'microsoft.sql_server', 'oracle.db', 'ibm.db2', 'ibm.informix', 'ibm.netezza', 'sap.hana', 'sap.maxdb', 'aws.dynamodb', 'aws.redshift', 'azure.cosmosdb', 'gcp.spanner', 'intersystems.cache', 'softwareag.adabas', 'actian.ingres', 'firebirdsql', 'h2database']) AS DbSystem,
-- @@ 2884,1
+          transform(lower(coalesce(nullIf(SpanAttributes['db.system.name'], ''), SpanAttributes['db.system'])), ['postgres', 'mssql', 'sqlserver', 'oracle', 'db2', 'informix', 'netezza', 'hanadb', 'maxdb', 'dynamodb', 'redshift', 'cosmosdb', 'spanner', 'intersystems_cache', 'adabas', 'ingres', 'firebird', 'h2'], ['postgresql', 'microsoft.sql_server', 'microsoft.sql_server', 'oracle.db', 'ibm.db2', 'ibm.informix', 'ibm.netezza', 'sap.hana', 'sap.maxdb', 'aws.dynamodb', 'aws.redshift', 'azure.cosmosdb', 'gcp.spanner', 'intersystems.cache', 'softwareag.adabas', 'actian.ingres', 'firebirdsql', 'h2database']) AS DbSystem,
-- === v76 ===
-- @@ 2,1
+-- projectRevision: 817fac9a37c0193806879e88c7eb514e894e3b28cd77a04d5ae9245d2e219a30
-- @@ 482,1
+    LastSeen SimpleAggregateFunction(max, DateTime),
+    Temporalities SimpleAggregateFunction(groupBitOr, UInt8)
-- @@ 489,0
+CREATE TABLE IF NOT EXISTS metric_resources (
+    OrgId LowCardinality(String),
+    Bucket DateTime,
+    ServiceName LowCardinality(String),
+    Job String,
+    Instance String,
+    ResourceAttributes Map(LowCardinality(String), String),
+    Samples SimpleAggregateFunction(sum, UInt64),
+    FirstSeen SimpleAggregateFunction(min, DateTime64(9)),
+    LastSeen SimpleAggregateFunction(max, DateTime64(9)),
+    FirstInsertedAt SimpleAggregateFunction(min, DateTime),
+    RetentionDays UInt16 DEFAULT 90
+)
+ENGINE = AggregatingMergeTree
+PARTITION BY toDate(Bucket)
+PRIMARY KEY (OrgId, toStartOfHour(Bucket), ServiceName)
+ORDER BY (OrgId, toStartOfHour(Bucket), ServiceName, Job, Instance, ResourceAttributes, Bucket, RetentionDays)
+TTL toDate(Bucket) + INTERVAL 90 DAY;
+
-- @@ 2493,0
+CREATE MATERIALIZED VIEW IF NOT EXISTS log_resource_attribute_keys_mv TO attribute_keys_hourly AS
+SELECT
+          OrgId,
+          toStartOfHour(toDateTime(Timestamp)) AS Hour,
+          arrayJoin(mapKeys(ResourceAttributes)) AS AttributeKey,
+          'log_resource' AS AttributeScope,
+          count() AS UsageCount
+        FROM logs
+        WHERE ResourceAttributes != map()
+        GROUP BY OrgId, Hour, AttributeKey, AttributeScope;
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS log_resource_attribute_values_mv TO attribute_values_hourly AS
+SELECT
+          OrgId,
+          toStartOfHour(toDateTime(Timestamp)) AS Hour,
+          AttributeKey,
+          AttributeValue,
+          'log_resource' AS AttributeScope,
+          count() AS UsageCount
+        FROM logs
+        ARRAY JOIN
+          mapKeys(ResourceAttributes) AS AttributeKey,
+          mapValues(ResourceAttributes) AS AttributeValue
+        WHERE AttributeValue != ''
+          AND length(AttributeValue) <= 128
+          AND NOT (length(AttributeValue) > 4 AND match(AttributeValue, '^[0-9]+([.][0-9]+)?$'))
+          AND NOT match(AttributeKey, '(_id|[.]id|Id|_ns)$')
+          AND AttributeKey NOT LIKE 'http.request.header.%'
+          AND AttributeKey NOT LIKE 'http.response.header.%'
+          AND NOT match(AttributeKey, '[.](uid|ip|mac|pid|parent_pid|start_time)$')
+          AND AttributeKey NOT IN ('k8s.pod.name', 'k8s.pod.hostname', 'k8s.job.name', 'k8s.replicaset.name', 'container.name', 'process.creation.time', 'faas.instance')
+        GROUP BY OrgId, Hour, AttributeKey, AttributeValue, AttributeScope;
+
-- @@ 2549,1
+          max(toDateTime(TimeUnix)) AS LastSeen,
+          groupBitOr(toUInt8(multiIf(AggregationTemporality = 1, 1, AggregationTemporality = 2, 2, 0))) AS Temporalities
-- @@ 2565,1
+          max(toDateTime(TimeUnix)) AS LastSeen,
+          toUInt8(0) AS Temporalities
-- @@ 2581,1
+          max(toDateTime(TimeUnix)) AS LastSeen,
+          groupBitOr(toUInt8(multiIf(AggregationTemporality = 1, 1, AggregationTemporality = 2, 2, 0))) AS Temporalities
-- @@ 2597,1
+          max(toDateTime(TimeUnix)) AS LastSeen,
+          groupBitOr(toUInt8(multiIf(AggregationTemporality = 1, 1, AggregationTemporality = 2, 2, 0))) AS Temporalities
-- @@ 2600,0
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS metric_exp_histogram_attribute_keys_mv TO attribute_keys_hourly AS
+SELECT
+          OrgId,
+          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
+          arrayJoin(mapKeys(Attributes)) AS AttributeKey,
+          'metric' AS AttributeScope,
+          count() AS UsageCount
+        FROM metrics_exponential_histogram
+        WHERE Attributes != map()
+        GROUP BY OrgId, Hour, AttributeKey, AttributeScope;
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS metric_exp_histogram_attribute_values_mv TO attribute_values_hourly AS
+SELECT
+          OrgId,
+          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
+          AttributeKey,
+          AttributeValue,
+          'metric' AS AttributeScope,
+          count() AS UsageCount
+        FROM metrics_exponential_histogram
+        ARRAY JOIN
+          mapKeys(Attributes) AS AttributeKey,
+          mapValues(Attributes) AS AttributeValue
+        WHERE AttributeValue != ''
+          AND length(AttributeValue) <= 128
+          AND NOT (length(AttributeValue) > 4 AND match(AttributeValue, '^[0-9]+([.][0-9]+)?$'))
+          AND NOT match(AttributeKey, '(_id|[.]id|Id|_ns)$')
+          AND AttributeKey NOT LIKE 'http.request.header.%'
+          AND AttributeKey NOT LIKE 'http.response.header.%'
+        GROUP BY OrgId, Hour, AttributeKey, AttributeValue, AttributeScope;
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS metric_gauge_attribute_keys_mv TO attribute_keys_hourly AS
+SELECT
+          OrgId,
+          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
+          arrayJoin(mapKeys(Attributes)) AS AttributeKey,
+          'metric' AS AttributeScope,
+          count() AS UsageCount
+        FROM metrics_gauge
+        WHERE Attributes != map()
+        GROUP BY OrgId, Hour, AttributeKey, AttributeScope;
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS metric_gauge_attribute_values_mv TO attribute_values_hourly AS
+SELECT
+          OrgId,
+          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
+          AttributeKey,
+          AttributeValue,
+          'metric' AS AttributeScope,
+          count() AS UsageCount
+        FROM metrics_gauge
+        ARRAY JOIN
+          mapKeys(Attributes) AS AttributeKey,
+          mapValues(Attributes) AS AttributeValue
+        WHERE AttributeValue != ''
+          AND length(AttributeValue) <= 128
+          AND NOT (length(AttributeValue) > 4 AND match(AttributeValue, '^[0-9]+([.][0-9]+)?$'))
+          AND NOT match(AttributeKey, '(_id|[.]id|Id|_ns)$')
+          AND AttributeKey NOT LIKE 'http.request.header.%'
+          AND AttributeKey NOT LIKE 'http.response.header.%'
+        GROUP BY OrgId, Hour, AttributeKey, AttributeValue, AttributeScope;
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS metric_histogram_attribute_keys_mv TO attribute_keys_hourly AS
+SELECT
+          OrgId,
+          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
+          arrayJoin(mapKeys(Attributes)) AS AttributeKey,
+          'metric' AS AttributeScope,
+          count() AS UsageCount
+        FROM metrics_histogram
+        WHERE Attributes != map()
+        GROUP BY OrgId, Hour, AttributeKey, AttributeScope;
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS metric_histogram_attribute_values_mv TO attribute_values_hourly AS
+SELECT
+          OrgId,
+          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
+          AttributeKey,
+          AttributeValue,
+          'metric' AS AttributeScope,
+          count() AS UsageCount
+        FROM metrics_histogram
+        ARRAY JOIN
+          mapKeys(Attributes) AS AttributeKey,
+          mapValues(Attributes) AS AttributeValue
+        WHERE AttributeValue != ''
+          AND length(AttributeValue) <= 128
+          AND NOT (length(AttributeValue) > 4 AND match(AttributeValue, '^[0-9]+([.][0-9]+)?$'))
+          AND NOT match(AttributeKey, '(_id|[.]id|Id|_ns)$')
+          AND AttributeKey NOT LIKE 'http.request.header.%'
+          AND AttributeKey NOT LIKE 'http.response.header.%'
+        GROUP BY OrgId, Hour, AttributeKey, AttributeValue, AttributeScope;
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS metric_resource_attribute_keys_mv TO attribute_keys_hourly AS
+SELECT
+          OrgId,
+          toStartOfHour(Bucket) AS Hour,
+          arrayJoin(mapKeys(ResourceAttributes)) AS AttributeKey,
+          'metric_resource' AS AttributeScope,
+          sum(Samples) AS UsageCount
+        FROM metric_resources
+        WHERE ResourceAttributes != map()
+        GROUP BY OrgId, Hour, AttributeKey, AttributeScope;
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS metric_resource_attribute_values_mv TO attribute_values_hourly AS
+SELECT
+          OrgId,
+          toStartOfHour(Bucket) AS Hour,
+          AttributeKey,
+          AttributeValue,
+          'metric_resource' AS AttributeScope,
+          sum(Samples) AS UsageCount
+        FROM metric_resources
+        ARRAY JOIN
+          mapKeys(ResourceAttributes) AS AttributeKey,
+          mapValues(ResourceAttributes) AS AttributeValue
+        WHERE AttributeValue != ''
+          AND length(AttributeValue) <= 128
+          AND NOT (length(AttributeValue) > 4 AND match(AttributeValue, '^[0-9]+([.][0-9]+)?$'))
+          AND NOT match(AttributeKey, '(_id|[.]id|Id|_ns)$')
+          AND AttributeKey NOT LIKE 'http.request.header.%'
+          AND AttributeKey NOT LIKE 'http.response.header.%'
+          AND NOT match(AttributeKey, '[.](uid|ip|mac|pid|parent_pid|start_time)$')
+          AND AttributeKey NOT IN ('k8s.pod.name', 'k8s.pod.hostname', 'k8s.job.name', 'k8s.replicaset.name', 'container.name', 'process.creation.time', 'faas.instance')
+        GROUP BY OrgId, Hour, AttributeKey, AttributeValue, AttributeScope;
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS metric_resources_exp_histogram_mv TO metric_resources AS
+SELECT
+          OrgId,
+          toStartOfFiveMinutes(toDateTime(TimeUnix)) AS Bucket,
+          ServiceName,
+          Attributes['job'] AS Job,
+          Attributes['instance'] AS Instance,
+          ResourceAttributes,
+          count() AS Samples,
+          min(TimeUnix) AS FirstSeen,
+          max(TimeUnix) AS LastSeen,
+          now() AS FirstInsertedAt,
+          RetentionDays
+        FROM metrics_exponential_histogram
+        WHERE bitAnd(Flags, 1) = 0
+        GROUP BY OrgId, Bucket, ServiceName, Job, Instance, ResourceAttributes, RetentionDays;
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS metric_resources_gauge_mv TO metric_resources AS
+SELECT
+          OrgId,
+          toStartOfFiveMinutes(toDateTime(TimeUnix)) AS Bucket,
+          ServiceName,
+          Attributes['job'] AS Job,
+          Attributes['instance'] AS Instance,
+          ResourceAttributes,
+          count() AS Samples,
+          min(TimeUnix) AS FirstSeen,
+          max(TimeUnix) AS LastSeen,
+          now() AS FirstInsertedAt,
+          RetentionDays
+        FROM metrics_gauge
+        WHERE bitAnd(Flags, 1) = 0
+        GROUP BY OrgId, Bucket, ServiceName, Job, Instance, ResourceAttributes, RetentionDays;
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS metric_resources_histogram_mv TO metric_resources AS
+SELECT
+          OrgId,
+          toStartOfFiveMinutes(toDateTime(TimeUnix)) AS Bucket,
+          ServiceName,
+          Attributes['job'] AS Job,
+          Attributes['instance'] AS Instance,
+          ResourceAttributes,
+          count() AS Samples,
+          min(TimeUnix) AS FirstSeen,
+          max(TimeUnix) AS LastSeen,
+          now() AS FirstInsertedAt,
+          RetentionDays
+        FROM metrics_histogram
+        WHERE bitAnd(Flags, 1) = 0
+        GROUP BY OrgId, Bucket, ServiceName, Job, Instance, ResourceAttributes, RetentionDays;
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS metric_resources_sum_mv TO metric_resources AS
+SELECT
+          OrgId,
+          toStartOfFiveMinutes(toDateTime(TimeUnix)) AS Bucket,
+          ServiceName,
+          Attributes['job'] AS Job,
+          Attributes['instance'] AS Instance,
+          ResourceAttributes,
+          count() AS Samples,
+          min(TimeUnix) AS FirstSeen,
+          max(TimeUnix) AS LastSeen,
+          now() AS FirstInsertedAt,
+          RetentionDays
+        FROM metrics_sum
+        WHERE bitAnd(Flags, 1) = 0
+        GROUP BY OrgId, Bucket, ServiceName, Job, Instance, ResourceAttributes, RetentionDays;
-- === v77 ===
-- @@ 2,1
+-- projectRevision: cf0c9d7f2cc5399a38579e9e1815f5c2b0b1447bed4c299252d3c26e315fe4e7
-- @@ 438,0
+    ObservedTimestamp Nullable(DateTime64(9)),
+    EventName LowCardinality(String) DEFAULT LogAttributes['event.name'],
+    DroppedAttributesCount Nullable(UInt32),
-- @@ 1396,0
+    Flags Nullable(UInt32),
+    DroppedAttributesCount Nullable(UInt32),
+    DroppedEventsCount Nullable(UInt32),
+    DroppedLinksCount Nullable(UInt32),
-- === v78 ===
-- @@ 2,1
+-- projectRevision: 91e37c510c371298e024d4ffaed4cf9e71670d7e57c1a78edf79b7295e56c5fe
-- @@ 82,1
+    RetentionDays UInt16 DEFAULT 30,
+    Provider LowCardinality(String),
+    Operation LowCardinality(String)
-- @@ 1615,1
+          RetentionDays,
+          if(SpanAttributes['gen_ai.provider.name'] != '', SpanAttributes['gen_ai.provider.name'], transform(SpanAttributes['gen_ai.system'], ['vertex_ai', 'gemini', 'az.ai.inference', 'az.ai.openai', 'xai'], ['gcp.vertex_ai', 'gcp.gemini', 'azure.ai.inference', 'azure.ai.openai', 'x_ai'], SpanAttributes['gen_ai.system'])) AS Provider,
+          SpanAttributes['gen_ai.operation.name'] AS Operation
-- === v79 ===
-- @@ 2,1
+-- projectRevision: 0d000c36ed74744eade75b4b16a9d795fa15bb8ef619a3bb83a835062f30ea32
-- @@ 1711,24
+SELECT
+          OrgId,
+          toDateTime(Timestamp) AS Timestamp,
+          TraceId,
+          SpanId,
+          ParentSpanId,
+          ServiceName,
+          coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv,
+          _exType AS ExceptionType,
+          _exMsg AS ExceptionMessage,
+          _exStack AS ExceptionStacktrace,
+          _topFrame AS TopFrame,
+          _hash AS FingerprintHash,
+          StatusMessage,
+          Duration,
+          _errorLabel AS ErrorLabel,
+          ResourceAttributes['service.version'] AS ServiceVersion,
+          if(SpanAttributes['user.id'] != '', SpanAttributes['user.id'], SpanAttributes['enduser.id']) AS UserId
+        FROM (
+        SELECT
+          OrgId,
+          Timestamp,
+          TraceId,
+          SpanId,
+          ParentSpanId,
+          ServiceName,
+          StatusMessage,
+          Duration,
+          ResourceAttributes,
+          SpanAttributes,
+          _exType,
+          _exMsg,
+          _exStack,
+          if(position(_exType, '/') > 0 AND _msgSig != '', 1, 3) AS _maxFrames,
+          arraySlice(if(length(_appFrames) > 0, _appFrames, _distinctFrames), 1, _maxFrames) AS _topFrames,
+          if(length(_topFrames) > 0, _topFrames[1], '') AS _topFrame,
+          arrayStringConcat(_topFrames, '\n') AS _fpFrames,
+          multiIf(
+            _customExtends AND _customExtension != '',
+            cityHash64(OrgId, ServiceName, _exType, _fpFrames, _msgSig, 'fp5', 'maple.fingerprint', _customExtension),
+            _customFp != '' AND NOT _customExtends,
+            cityHash64(OrgId, ServiceName, 'maple.fingerprint', _customFp),
+            cityHash64(OrgId, ServiceName, _exType, _fpFrames, _msgSig, 'fp5')
+          ) AS _hash,
+          if(_exType != '' AND NOT _spanKeyed, _exType, _statusLabel) AS _errorLabel
+        FROM (
+        SELECT
+          OrgId,
+          Timestamp,
+          TraceId,
+          SpanId,
+          ParentSpanId,
+          ServiceName,
+          StatusMessage,
+          Duration,
+          ResourceAttributes,
+          SpanAttributes,
+          _exType,
+          _exMsg,
+          _exStack,
+          _customFp,
+          _customExtension,
+          _spanKeyed,
+          _customExtends,
-- @@ 1736,12
-- @@ 1749,25
-- @@ 1784,2
-- @@ 1787,93
-- @@ 1892,2
-- @@ 1901,9
+          arrayFilter((frame, i) -> i = 1 OR frame != _normFrames[i - 1], _normFrames, arrayEnumerate(_normFrames)) AS _distinctFrames,
+          arrayFilter(frame -> NOT match(frame, '(^|[ \\t("@/])(node_modules|site-packages|dist-packages|gems|pkg/mod)/|/python#/|/ruby/#/|/usr/local/go/src/|/rustc/|\\.cargo/registry/|^[ \\t]*at (java|javax|jdk|sun|kotlin|kotlinx|scala)\\.'), _distinctFrames) AS _appFrames
+        FROM (
-- @@ 1912,1
+          Timestamp,
-- @@ 1917,6
+          SpanName,
+          SpanKind,
-- @@ 1925,44
+          ResourceAttributes,
+          SpanAttributes,
+          _exType,
+          _exMsg,
+          _exStack,
+          _msgText,
+          _customFp,
+          _customExtension,
-- @@ 1971,9
-- @@ 1981,2
-- @@ 1984,6
-- @@ 2003,7
-- @@ 2011,27
+            JSONType(_msgText, 'title') = 'String' AND JSONExtractString(_msgText, 'title') != '', JSONExtractString(_msgText, 'title'),
+            JSONType(_msgText, 'message') = 'String' AND JSONExtractString(_msgText, 'message') != '', JSONExtractString(_msgText, 'message'),
+            JSONType(_msgText, 'error') = 'String' AND JSONExtractString(_msgText, 'error') != '', JSONExtractString(_msgText, 'error'),
+            JSONType(_msgText, '_tag') = 'String' AND JSONExtractString(_msgText, '_tag') != '', JSONExtractString(_msgText, '_tag'),
+            JSONType(_msgText, 'reason') = 'String' AND JSONExtractString(_msgText, 'reason') != '', JSONExtractString(_msgText, 'reason'),
+            JSONType(_msgText, 'name') = 'String' AND JSONExtractString(_msgText, 'name') != '', JSONExtractString(_msgText, 'name'),
+            JSONType(_msgText, 'type') = 'String' AND JSONExtractString(_msgText, 'type') != '', extract(JSONExtractString(_msgText, 'type'), '([^/]+)$'),
+            'JSON error'
+          ) AS _jsonLabel,
-- @@ 2041,1
-- @@ 2045,11
+          ) AS _normFrames
+        FROM (
+        SELECT
+          OrgId,
+          Timestamp,
+          TraceId,
+          SpanId,
+          ParentSpanId,
+          ServiceName,
+          SpanName,
+          SpanKind,
+          StatusMessage,
+          Duration,
+          ResourceAttributes,
+          SpanAttributes,
+          if(
+            _ei > 0, EventsAttributes[_ei]['exception.type'],
+            if(_useAttrs, coalesce(nullIf(SpanAttributes['exception.type'], ''), SpanAttributes['error.type']), '')
+          ) AS _exType,
+          if(
+            _ei > 0, EventsAttributes[_ei]['exception.message'],
+            if(_useAttrs, coalesce(nullIf(SpanAttributes['exception.message'], ''), SpanAttributes['error.message']), StatusMessage)
+          ) AS _exMsg,
+          if(
+            _ei > 0, EventsAttributes[_ei]['exception.stacktrace'],
+            if(_useAttrs, SpanAttributes['exception.stacktrace'], '')
+          ) AS _exStack,
+          if(StatusMessage = '', _exMsg, StatusMessage) AS _msgText,
+          substringUTF8(
+            replaceRegexpAll(coalesce(nullIf(replaceRegexpAll(if(_ei > 0, EventsAttributes[_ei]['maple.fingerprint'], ''), '^[ \\t\\n\\r]+|[ \\t\\n\\r]+$', ''), ''), SpanAttributes['maple.fingerprint']), '^[ \\t\\n\\r]+|[ \\t\\n\\r]+$', ''),
+            1, 200
+          ) AS _customFp,
+          replaceRegexpAll(replaceRegexpAll(_customFp, '\\{\\{ ?default ?\\}\\}', ''), '^[ \\t\\n\\r]+|[ \\t\\n\\r]+$', '') AS _customExtension,
-- @@ 2057,1
+            line -> match(line, '^[ \\t]*at |^[ \\t]*File "|^[ \\t]+from [^ ]+:[0-9]+|^[^ \\t@{"\\[]+@[^ \\t]*:[0-9]+|^[ \\t]*[^ \\t@{"\\[]*@([a-z][a-z0-9+.-]*:)?/[^ \\t]*:[0-9]+|^[ \\t]+[^ \\t]+\\.(go|rs):[0-9]+|^[0-9]+ +\\S.* +0x[0-9a-fA-F]+|^[^ \\t]+ \\([^ ()]+\\.go:[0-9]+\\)\\r?$')
-- @@ 2063,7
+          ) AS _frameLines
+        FROM (
+        SELECT
+          OrgId,
+          Timestamp,
+          TraceId,
+          SpanId,
+          ParentSpanId,
+          ServiceName,
+          SpanName,
+          SpanKind,
+          StatusMessage,
+          Duration,
+          ResourceAttributes,
+          SpanAttributes,
+          EventsAttributes,
+          arrayFirstIndex(n -> n = 'exception', EventsName) AS _ei,
+          _ei = 0 AND StatusMessage = '' AS _useAttrs,
+          toUInt16OrZero(
+            if(
+              SpanAttributes['http.response.status_code'] != '',
+              SpanAttributes['http.response.status_code'],
+              SpanAttributes['http.status_code']
-- @@ 2071,11
+          ) AS _httpStatus
+        FROM traces
+        WHERE StatusCode = 'Error'
+        )
+        WHERE NOT (
+            _httpStatus >= 400 AND _httpStatus < 500
+            AND _ei = 0
+            AND SpanAttributes['exception.type'] = ''
+            AND (SpanAttributes['error.type'] = '' OR SpanAttributes['error.type'] = toString(_httpStatus))
+          )
+        )
+        )
+        )
+        );
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS error_events_mv TO error_events AS
+SELECT
+          OrgId,
+          toDateTime(Timestamp) AS Timestamp,
+          TraceId,
+          SpanId,
+          ParentSpanId,
+          ServiceName,
+          coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv,
+          _exType AS ExceptionType,
+          _exMsg AS ExceptionMessage,
+          _exStack AS ExceptionStacktrace,
+          _topFrame AS TopFrame,
+          _hash AS FingerprintHash,
+          StatusMessage,
+          Duration,
+          _errorLabel AS ErrorLabel,
+          ResourceAttributes['service.version'] AS ServiceVersion,
+          if(SpanAttributes['user.id'] != '', SpanAttributes['user.id'], SpanAttributes['enduser.id']) AS UserId
+        FROM (
+        SELECT
+          OrgId,
+          Timestamp,
+          TraceId,
+          SpanId,
+          ParentSpanId,
+          ServiceName,
+          StatusMessage,
+          Duration,
+          ResourceAttributes,
+          SpanAttributes,
+          _exType,
+          _exMsg,
+          _exStack,
+          if(position(_exType, '/') > 0 AND _msgSig != '', 1, 3) AS _maxFrames,
+          arraySlice(if(length(_appFrames) > 0, _appFrames, _distinctFrames), 1, _maxFrames) AS _topFrames,
-- @@ 2084,1
-- @@ 2092,1
+          if(_exType != '' AND NOT _spanKeyed, _exType, _statusLabel) AS _errorLabel
+        FROM (
+        SELECT
+          OrgId,
+          Timestamp,
+          TraceId,
+          SpanId,
+          ParentSpanId,
+          ServiceName,
+          StatusMessage,
+          Duration,
+          ResourceAttributes,
+          SpanAttributes,
+          _exType,
+          _exMsg,
+          _exStack,
+          _customFp,
+          _customExtension,
+          _spanKeyed,
+          _customExtends,
+          if(_spanKeyed, SpanName, _msgText) AS _sigText,
+          _isJson AND JSONType(_msgText) = 'Object' AS _isJsonObj,
-- @@ 2094,11
+            _isJsonObj, _jsonSig,
+            concat(
+              if(_spanKeyed, concat('span:', SpanKind, ' '), ''),
+              substringUTF8(
+              replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(substringUTF8(_sigText, 1, 1000), '\\x1b\\[[0-9;]*m', ''), '^((\\[Error\\]|[\\s\\S]*?DB::Exception:)[\\s\\S]*?)( [Ii]n scope | [Ww]hile processing )[\\s\\S]*', '\\1'), 'RouteNotFound \\(([A-Z]+) [^ \\t\\r\\n]*\\)?', 'RouteNotFound (\\1 PATH)'), '^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) /[^ \\t\\r\\n]* not found([\\r\\n]|$)', '\\1 PATH not found\\2'), '\\bCannot (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) /[^ \\t\\r\\n]*', 'Cannot \\1 PATH'), '\\bRoute (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS):/[^ \\t\\r\\n]* not found', 'Route \\1:PATH not found'), 'No route found for "([A-Z]+) [^"\\r\\n]*"', 'No route found for "\\1 PATH"'), '(^|[ \\t\\r\\n\'"(`=])~/[^ \'"`:,)]*', '\\1PATH'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '\\b[a-z]{2,8}_[a-z]*[A-Z0-9][A-Za-z0-9]{8,}\\b', 'ID'), '\\b[0-9A-HJKMNP-TV-Z]{26}\\b', 'ID'), '\\b(HTTP|[Ss]tatus_?[Cc]ode|[Ss]tatus|returned|code|failed|failed with)(:? ?|=)([1-4][0-9][0-9]|500)\\b', '\\1\\2§\\3'), '\\b(HTTP|[Ss]tatus_?[Cc]ode|[Ss]tatus|returned|code|failed|failed with)(:? ?|=)5(0[1-9]|[1-9][0-9])\\b', '\\1\\2§5xx'), '(^|[^§0-9A-Za-z_.])([1-4][0-9][0-9]|500) (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) ', '\\1§\\2 \\3 '), '(^|[^§0-9A-Za-z_.])5(0[1-9]|[1-9][0-9]) (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) ', '\\1§5xx \\3 '), '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/[^/? \\t\\r\\n\'"`:,)]*[~@%$][^/? \\t\\r\\n\'"`:,)]*', '/#'), '([/.])v[0-9]+(alpha|beta|rc)[0-9]+([./?<> \\t\\r\\n\'"`:,)]|$)', '\\1v#\\2#\\3'), '[.](js|mjs|cjs|jsx|ts|tsx|css|map|json|html|htm|xml|txt|md|csv|pdf|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|wasm|zip|gz|ya?ml|php|py|rb|go|rs|java|sql|log)([/?<> \\t\\r\\n\'"`:,)]|$)', '⸱\\1\\2'), '/[^⸱/?<> \\t\\r\\n\'"`:,)]*[0-9][^0-9⸱/?<> \\t\\r\\n\'"`:,)][^⸱/?<> \\t\\r\\n\'"`:,)]*[0-9][^⸱/?<> \\t\\r\\n\'"`:,)]*([/?<> \\t\\r\\n\'"`:,)]|$)', '/#\\1'), '/[^⸱/?<> \\t\\r\\n\'"`:,)]*[0-9][^0-9⸱/?<> \\t\\r\\n\'"`:,)][^⸱/?<> \\t\\r\\n\'"`:,)]*[0-9][^⸱/?<> \\t\\r\\n\'"`:,)]*([/?<> \\t\\r\\n\'"`:,)]|$)', '/#\\1'), '/[0-9][^⸱/?<> \\t\\r\\n\'"`:,)]{4,}([/?<> \\t\\r\\n\'"`:,)]|$)', '/#\\1'), '/[0-9][^⸱/?<> \\t\\r\\n\'"`:,)]{4,}([/?<> \\t\\r\\n\'"`:,)]|$)', '/#\\1'), '/[^.⸱/?<> \\t\\r\\n\'"`:,)]+[.][^.⸱/?<> \\t\\r\\n\'"`:,)]+([.][^.⸱/?<> \\t\\r\\n\'"`:,)]+)*[.][^A-Z.⸱/?<> \\t\\r\\n\'"`:,)][^.⸱/?<> \\t\\r\\n\'"`:,)]*([/?<> \\t\\r\\n\'"`:,)]|$)', '/#\\2'), '/[^.⸱/?<> \\t\\r\\n\'"`:,)]+([.][^.⸱/?<> \\t\\r\\n\'"`:,)]+)*[.][^A-Z.⸱/?<> \\t\\r\\n\'"`:,)][^.⸱/?<> \\t\\r\\n\'"`:,)]*/', '/#/'), '/[^.⸱/?<> \\t\\r\\n\'"`:,)]+([.][^.⸱/?<> \\t\\r\\n\'"`:,)]+)*[.][^A-Z.⸱/?<> \\t\\r\\n\'"`:,)][^.⸱/?<> \\t\\r\\n\'"`:,)]*/', '/#/'), '⸱', '.'), '\'[^\' ]*([.][.][.]|[*]{3,})[^\' ]*\'', '\'#\''), '"[^" ]*([.][.][.]|[*]{3,})[^" ]*"', '"#"'), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '\'[^\' ]*/[^\' ]*\'|\'[^\' ]{25,}\'', '\'#\''), '"[^" ]*/[^" ]*"|"[^" ]{25,}"', '"#"'), '`[^` ]*/[^` ]*`|`[^` ]{25,}`', '`#`'), '(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{20,})', '\\1⟦\\2⟧'), '⟦([^⟧0-9]*)⟧', '\\1'), '⟦([^⟧A-Z]*)⟧', '\\1'), '⟦([^⟧a-z]*)⟧', '\\1'), '⟦[^⟧]*⟧', '#'), '(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{10,})', '\\1⟦\\2⟧'), '⟦([^⟧]*[_-][^⟧]*)⟧', '\\1'), '⟦(0[xX][0-9a-fA-F]*)⟧', '\\1'), '⟦([^⟧]*[a-z][^⟧]*[A-Z][^⟧]*)⟧', '\\1'), '⟦([^⟧]*[A-Z][^⟧]*[a-z][^⟧]*)⟧', '\\1'), '⟦[^⟧]*[0-9][A-Za-z]+[0-9]+[A-Za-z]+[0-9][^⟧]*⟧', '#'), '⟦([^⟧]*)⟧', '\\1'), '(§[1-4][0-9][0-9]|§500|§5xx)|[0-9a-fA-F-]{6,}|[0-9]+', '\\1#'), '§([1-4][0-9][0-9]|500|5xx)#', '\\1'),
+              1, 120
+            )
+            )
+          ) AS _msgSig,
-- @@ 2106,10
-- @@ 2128,2
-- @@ 2137,7
+          arrayFilter((frame, i) -> i = 1 OR frame != _normFrames[i - 1], _normFrames, arrayEnumerate(_normFrames)) AS _distinctFrames,
+          arrayFilter(frame -> NOT match(frame, '(^|[ \\t("@/])(node_modules|site-packages|dist-packages|gems|pkg/mod)/|/python#/|/ruby/#/|/usr/local/go/src/|/rustc/|\\.cargo/registry/|^[ \\t]*at (java|javax|jdk|sun|kotlin|kotlinx|scala)\\.'), _distinctFrames) AS _appFrames
+        FROM (
+        SELECT
+          OrgId,
+          Timestamp,
+          TraceId,
+          SpanId,
+          ParentSpanId,
+          ServiceName,
+          SpanName,
+          SpanKind,
+          StatusMessage,
+          Duration,
+          ResourceAttributes,
+          SpanAttributes,
+          _exType,
+          _exMsg,
+          _exStack,
+          _msgText,
+          _customFp,
+          _customExtension,
+          (_exType = '' OR match(_exType, '^([0-9]+|_OTHER)$'))
+            AND _msgText = '' AND _exStack = '' AND SpanName != '' AS _spanKeyed,
+          match(_customFp, '\\{\\{ ?default ?\\}\\}') AS _customExtends,
+          isValidJSON(_msgText) AS _isJson,
+          arrayStringConcat(
+            arraySort(
+              arrayMap(
+                kv -> concat(kv.1, '=', if(
+                  kv.1 = 'type',
+                  replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(kv.2, '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '[0-9a-fA-F-]{6,}|[0-9]+', '#'),
+                  replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(kv.2, '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '"[^" ]*/[^" ]*"', '"#"'), '[0-9a-fA-F-]{6,}|[0-9]+', '#')
+                )),
+                JSONExtractKeysAndValuesRaw(_msgText)
+              )
+            ),
+            '|'
+          ) AS _jsonSig,
+          multiIf(
+            JSONType(_msgText, 'title') = 'String' AND JSONExtractString(_msgText, 'title') != '', JSONExtractString(_msgText, 'title'),
+            JSONType(_msgText, 'message') = 'String' AND JSONExtractString(_msgText, 'message') != '', JSONExtractString(_msgText, 'message'),
+            JSONType(_msgText, 'error') = 'String' AND JSONExtractString(_msgText, 'error') != '', JSONExtractString(_msgText, 'error'),
+            JSONType(_msgText, '_tag') = 'String' AND JSONExtractString(_msgText, '_tag') != '', JSONExtractString(_msgText, '_tag'),
+            JSONType(_msgText, 'reason') = 'String' AND JSONExtractString(_msgText, 'reason') != '', JSONExtractString(_msgText, 'reason'),
+            JSONType(_msgText, 'name') = 'String' AND JSONExtractString(_msgText, 'name') != '', JSONExtractString(_msgText, 'name'),
+            JSONType(_msgText, 'type') = 'String' AND JSONExtractString(_msgText, 'type') != '', extract(JSONExtractString(_msgText, 'type'), '([^/]+)$'),
+            'JSON error'
+          ) AS _jsonLabel,
+          arrayMap(
+            line -> replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(line, '@v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*', '@#'), '\\(index [0-9]+\\)', '(index #)'), 'file:///bundle/', ''), 'https?://[^/ )]+', ''), '(^|[ \\t("@])(file://)?([/.][^ \\t()"]*)?/(node_modules|site-packages|dist-packages|gems|pkg/mod)/', '\\1\\4/'), '([/-])v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*/', '\\1#/'), '(/python)[0-9]+\\.[0-9]+/', '\\1#/'), '(/\\$bunfs|[A-Z]:/~BUN)/root/', ''), '(\\$\\$Lambda|\\$Proxy|jdk\\.proxy|Generated[A-Za-z]*Accessor)\\$?[0-9]+', '\\1'), '(\\$(HibernateProxy|ByteBuddy|MockitoMock))\\$[A-Za-z0-9]+', '\\1'), '(-[A-Za-z0-9_-]{8})+\\.js', '.js'), '(-[A-Za-z0-9_-]{8})+\\.css', '.css'), '(/_astro/[^/ ).]+)\\.[A-Za-z0-9_-]{8}\\.js', '\\1.js'), ':[0-9]+|line [0-9]+|0x[0-9a-fA-F]+|[0-9a-fA-F]{8,}|[0-9]{6,}', ''), '^([ \\t]*at (async |new )?)([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$]))([.]([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$])))* \\(', '\\1('), '^([ \\t]*at (async |new )?)(([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$]))[.])+([^ ()]+ \\()', '\\1\\6'), '^[</.]*([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$]))([</.]+([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$])))*[</.]*@', '@'), '^(([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$]))[</.]+)+([^@ \\t]+@)', '\\4'),
+            arraySlice(
+              if(match(_frameLines[1], '^[ \\t]*File "'), arrayReverse(_frameLines), _frameLines),
+              1, 10
-- @@ 2145,1
+          ) AS _normFrames
+        FROM (
-- @@ 2148,1
+          Timestamp,
-- @@ 2153,6
+          SpanName,
+          SpanKind,
-- @@ 2161,27
+          ResourceAttributes,
+          SpanAttributes,
-- @@ 2200,2
-- @@ 2203,8
-- @@ 2215,2
-- @@ 2218,2
+          arrayFilter(
+            line -> match(line, '^[ \\t]*at |^[ \\t]*File "|^[ \\t]+from [^ ]+:[0-9]+|^[^ \\t@{"\\[]+@[^ \\t]*:[0-9]+|^[ \\t]*[^ \\t@{"\\[]*@([a-z][a-z0-9+.-]*:)?/[^ \\t]*:[0-9]+|^[ \\t]+[^ \\t]+\\.(go|rs):[0-9]+|^[0-9]+ +\\S.* +0x[0-9a-fA-F]+|^[^ \\t]+ \\([^ ()]+\\.go:[0-9]+\\)\\r?$')
+              AND position(line, '(definition)') = 0
+              AND NOT match(line, '^[ \\t]*at \\[')
+              AND NOT match(line, '^[ \\t]*at ([^(:]|:[^0-9])*:?$')
+              AND NOT match(line, '^[ \\t]*at ([^(]* \\()?(<anonymous>\\)?$|native(:|\\)|$)|node:|ext:)'),
+            splitByChar('\n', _exStack)
+          ) AS _frameLines
+        FROM (
+        SELECT
+          OrgId,
+          Timestamp,
+          TraceId,
+          SpanId,
+          ParentSpanId,
+          ServiceName,
+          SpanName,
+          SpanKind,
+          StatusMessage,
+          Duration,
+          ResourceAttributes,
+          SpanAttributes,
+          EventsAttributes,
+          arrayFirstIndex(n -> n = 'exception', EventsName) AS _ei,
+          _ei = 0 AND StatusMessage = '' AS _useAttrs,
+          toUInt16OrZero(
+            if(
+              SpanAttributes['http.response.status_code'] != '',
+              SpanAttributes['http.response.status_code'],
+              SpanAttributes['http.status_code']
+            )
+          ) AS _httpStatus
+        FROM traces
+        WHERE StatusCode = 'Error'
+        )
+        WHERE NOT (
+            _httpStatus >= 400 AND _httpStatus < 500
+            AND _ei = 0
+            AND SpanAttributes['exception.type'] = ''
+            AND (SpanAttributes['error.type'] = '' OR SpanAttributes['error.type'] = toString(_httpStatus))
+          )
+        )
+        )
+        )
+        );
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS error_fingerprint_lineage_mv TO error_fingerprint_lineage AS
+SELECT
+          OrgId,
+          toStartOfMinute(toDateTime(Timestamp)) AS Minute,
+          _hash AS FingerprintHash,
+          _prevHash AS PreviousFingerprintHash
+        FROM (
+        SELECT
+          OrgId,
+          Timestamp,
+          if(position(_exType, '/') > 0 AND _msgSig != '', 1, 3) AS _maxFrames,
+          arraySlice(if(length(_appFrames) > 0, _appFrames, _distinctFrames), 1, _maxFrames) AS _topFrames,
+          if(position(_exType, '/') > 0 AND _prevMsgSig != '', 1, 3) AS _prevMaxFrames,
+          arraySlice(if(length(_prevAppFrames) > 0, _prevAppFrames, _prevDistinctFrames), 1, _prevMaxFrames) AS _prevTopFrames,
+          arrayStringConcat(_topFrames, '\n') AS _fpFrames,
+          arrayStringConcat(_prevTopFrames, '\n') AS _prevFpFrames,
+          multiIf(
+            _customExtends AND _customExtension != '',
+            cityHash64(OrgId, ServiceName, _exType, _fpFrames, _msgSig, 'fp5', 'maple.fingerprint', _customExtension),
+            _customFp != '' AND NOT _customExtends,
+            cityHash64(OrgId, ServiceName, 'maple.fingerprint', _customFp),
+            cityHash64(OrgId, ServiceName, _exType, _fpFrames, _msgSig, 'fp5')
+          ) AS _hash,
+          multiIf(
+            (_customFp != '' AND NOT _customExtends) OR _spanKeyed,
+            _hash,
+            _customExtends AND _customExtension != '',
+            cityHash64(OrgId, ServiceName, _exType, _prevFpFrames, _prevMsgSig, 'fp4', 'maple.fingerprint', _customExtension),
+            cityHash64(OrgId, ServiceName, _exType, _prevFpFrames, _prevMsgSig, 'fp4')
+          ) AS _prevHash
+        FROM (
+        SELECT
+          OrgId,
+          Timestamp,
+          ServiceName,
+          _exType,
+          _customFp,
+          _customExtension,
+          _spanKeyed,
+          _customExtends,
+          if(_spanKeyed, SpanName, _msgText) AS _sigText,
-- @@ 2221,25
-- @@ 2256,2
-- @@ 2266,0
+          arrayFilter((frame, i) -> i = 1 OR frame != _normFrames[i - 1], _normFrames, arrayEnumerate(_normFrames)) AS _distinctFrames,
+          arrayFilter(frame -> NOT match(frame, '(^|[ \\t("@/])(node_modules|site-packages|dist-packages|gems|pkg/mod)/|/python#/|/ruby/#/|/usr/local/go/src/|/rustc/|\\.cargo/registry/|^[ \\t]*at (java|javax|jdk|sun|kotlin|kotlinx|scala)\\.'), _distinctFrames) AS _appFrames,
+          arrayFilter((frame, i) -> i = 1 OR frame != _prevNormFrames[i - 1], _prevNormFrames, arrayEnumerate(_prevNormFrames)) AS _prevDistinctFrames,
+          arrayFilter(frame -> NOT match(frame, '(^|[ \\t("@/])(node_modules|site-packages|dist-packages|gems|pkg/mod)/|/python#/|/ruby/#/|/usr/local/go/src/|/rustc/|\\.cargo/registry/|^[ \\t]*at (java|javax|jdk|sun|kotlin|kotlinx|scala)\\.'), _prevDistinctFrames) AS _prevAppFrames
+        FROM (
+        SELECT
+          OrgId,
+          Timestamp,
+          ServiceName,
+          SpanName,
+          SpanKind,
+          StatusMessage,
+          _ei,
+          _exType,
+          _msgText,
+          _customFp,
+          _customExtension,
+          (_exType = '' OR match(_exType, '^([0-9]+|_OTHER)$'))
+            AND _msgText = '' AND _exStack = '' AND SpanName != '' AS _spanKeyed,
+          match(_customFp, '\\{\\{ ?default ?\\}\\}') AS _customExtends,
+          isValidJSON(_msgText) AS _isJson,
+          arrayStringConcat(
+            arraySort(
+              arrayMap(
+                kv -> concat(kv.1, '=', if(
+                  kv.1 = 'type',
+                  replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(kv.2, '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '[0-9a-fA-F-]{6,}|[0-9]+', '#'),
+                  replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(kv.2, '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '"[^" ]*/[^" ]*"', '"#"'), '[0-9a-fA-F-]{6,}|[0-9]+', '#')
+                )),
+                JSONExtractKeysAndValuesRaw(_msgText)
+              )
+            ),
+            '|'
+          ) AS _jsonSig,
+          arrayMap(
+            line -> replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(line, '@v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*', '@#'), '\\(index [0-9]+\\)', '(index #)'), 'file:///bundle/', ''), 'https?://[^/ )]+', ''), '(^|[ \\t("@])(file://)?([/.][^ \\t()"]*)?/(node_modules|site-packages|dist-packages|gems|pkg/mod)/', '\\1\\4/'), '([/-])v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*/', '\\1#/'), '(/python)[0-9]+\\.[0-9]+/', '\\1#/'), '(/\\$bunfs|[A-Z]:/~BUN)/root/', ''), '(\\$\\$Lambda|\\$Proxy|jdk\\.proxy|Generated[A-Za-z]*Accessor)\\$?[0-9]+', '\\1'), '(\\$(HibernateProxy|ByteBuddy|MockitoMock))\\$[A-Za-z0-9]+', '\\1'), '(-[A-Za-z0-9_-]{8})+\\.js', '.js'), '(-[A-Za-z0-9_-]{8})+\\.css', '.css'), '(/_astro/[^/ ).]+)\\.[A-Za-z0-9_-]{8}\\.js', '\\1.js'), ':[0-9]+|line [0-9]+|0x[0-9a-fA-F]+|[0-9a-fA-F]{8,}|[0-9]{6,}', ''), '^([ \\t]*at (async |new )?)([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$]))([.]([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$])))* \\(', '\\1('), '^([ \\t]*at (async |new )?)(([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$]))[.])+([^ ()]+ \\()', '\\1\\6'), '^[</.]*([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$]))([</.]+([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$])))*[</.]*@', '@'), '^(([A-Za-z_$][A-Za-z0-9_$]?|[A-Za-z_$]([0-9$][A-Za-z0-9_$]|[A-Za-z0-9_$][0-9$]))[</.]+)+([^@ \\t]+@)', '\\4'),
+            arraySlice(
+              if(match(_frameLines[1], '^[ \\t]*File "'), arrayReverse(_frameLines), _frameLines),
+              1, 10
+            )
+          ) AS _normFrames,
+          arrayMap(
+            line -> replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(line, '@v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*', '@#'), '\\(index [0-9]+\\)', '(index #)'), 'file:///bundle/', ''), 'https?://[^/ )]+', ''), '(^|[ \\t("@])(file://)?([/.][^ \\t()"]*)?/(node_modules|site-packages|dist-packages|gems|pkg/mod)/', '\\1\\4/'), '([/-])v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*/', '\\1#/'), '(/python)[0-9]+\\.[0-9]+/', '\\1#/'), '(/\\$bunfs|[A-Z]:/~BUN)/root/', ''), '(\\$\\$Lambda|\\$Proxy|jdk\\.proxy|Generated[A-Za-z]*Accessor)\\$?[0-9]+', '\\1'), '(\\$(HibernateProxy|ByteBuddy|MockitoMock))\\$[A-Za-z0-9]+', '\\1'), '(-[A-Za-z0-9_-]{8})+\\.js', '.js'), '(-[A-Za-z0-9_-]{8})+\\.css', '.css'), '(/_astro/[^/ ).]+)\\.[A-Za-z0-9_-]{8}\\.js', '\\1.js'), ':[0-9]+|line [0-9]+|0x[0-9a-fA-F]+|[0-9a-fA-F]{8,}|[0-9]{6,}', ''),
+            arraySlice(
+              if(match(_prevFrameLines[1], '^[ \\t]*File "'), arrayReverse(_prevFrameLines), _prevFrameLines),
+              1, 10
+            )
+          ) AS _prevNormFrames
+        FROM (
+        SELECT
+          OrgId,
+          Timestamp,
+          ServiceName,
+          SpanName,
+          SpanKind,
+          StatusMessage,
+          _ei,
+          if(
+            _ei > 0, EventsAttributes[_ei]['exception.type'],
+            if(_useAttrs, coalesce(nullIf(SpanAttributes['exception.type'], ''), SpanAttributes['error.type']), '')
+          ) AS _exType,
+          if(
+            _ei > 0, EventsAttributes[_ei]['exception.message'],
+            if(_useAttrs, coalesce(nullIf(SpanAttributes['exception.message'], ''), SpanAttributes['error.message']), StatusMessage)
+          ) AS _exMsg,
+          if(
+            _ei > 0, EventsAttributes[_ei]['exception.stacktrace'],
+            if(_useAttrs, SpanAttributes['exception.stacktrace'], '')
+          ) AS _exStack,
+          if(StatusMessage = '', _exMsg, StatusMessage) AS _msgText,
+          substringUTF8(
+            replaceRegexpAll(coalesce(nullIf(replaceRegexpAll(if(_ei > 0, EventsAttributes[_ei]['maple.fingerprint'], ''), '^[ \\t\\n\\r]+|[ \\t\\n\\r]+$', ''), ''), SpanAttributes['maple.fingerprint']), '^[ \\t\\n\\r]+|[ \\t\\n\\r]+$', ''),
+            1, 200
+          ) AS _customFp,
+          replaceRegexpAll(replaceRegexpAll(_customFp, '\\{\\{ ?default ?\\}\\}', ''), '^[ \\t\\n\\r]+|[ \\t\\n\\r]+$', '') AS _customExtension,
-- @@ 2274,18
-- @@ 2299,76
+          ) AS _prevFrameLines
+        FROM (
+        SELECT
+          OrgId,
+          Timestamp,
+          ServiceName,
+          SpanName,
+          SpanKind,
+          StatusMessage,
+          SpanAttributes,
+          EventsAttributes,
+          arrayFirstIndex(n -> n = 'exception', EventsName) AS _ei,
+          _ei = 0 AND StatusMessage = '' AS _useAttrs,
-- @@ 2382,5
-- @@ 2389,10
+        )
+        WHERE NOT (
-- @@ 2404,1
+        )
+        )
+        )
+        )
+        WHERE _hash != _prevHash;
-- === v80 ===
-- @@ 2,1
+-- projectRevision: d28c0dad52b70d48596f3a772424e04344b3fa94b51a3ee9bad004e8862a2539
-- @@ 1405,0
+    DeploymentEnv LowCardinality(String) DEFAULT coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']),
-- === v81 ===
-- @@ 2,1
+-- projectRevision: 58615c9934ebbb11eb39308993e17805297ea59b2f24ecc2762527165da090f9
-- @@ 443,0
+    DeploymentEnv LowCardinality(String) DEFAULT coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']),
-- === v82 ===
-- @@ 2,1
+-- projectRevision: c21fc471f0cd54301f97fcb15cdbcdc6db7b69162ddac77142e2ee00b8b0b4a2
-- @@ 384,0
+CREATE TABLE IF NOT EXISTS gcp_metrics_hourly (
+    OrgId LowCardinality(String),
+    MetricType LowCardinality(String),
+    MetricName LowCardinality(String),
+    Hour DateTime,
+    ServiceName LowCardinality(String),
+    Resource Map(LowCardinality(String), String),
+    Attributes Map(LowCardinality(String), String),
+    Total SimpleAggregateFunction(sum, Float64),
+    Samples SimpleAggregateFunction(sum, UInt64),
+    DatabaseMinutes AggregateFunction(uniqIf, DateTime, UInt8),
+    RetentionDays UInt16 DEFAULT 90
+)
+ENGINE = AggregatingMergeTree
+PARTITION BY toDate(Hour)
+ORDER BY (OrgId, MetricType, MetricName, Hour, ServiceName, Resource, Attributes, RetentionDays)
+TTL toDate(Hour) + INTERVAL 90 DAY;
+
-- @@ 2376,0
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS gcp_metrics_hourly_gauge_mv TO gcp_metrics_hourly AS
+SELECT
+          OrgId,
+          'gauge' AS MetricType,
+          MetricName,
+          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
+          ServiceName,
+          mapFilter((k, v) -> has(['service.name', 'cloud.account.id', 'cloud.region', 'k8s.container.name', 'k8s.namespace.name', 'k8s.cluster.name', 'gcp.resource.labels.location', 'host.name', 'cloud.availability_zone', 'gcp.resource.labels.database_id', 'gcp.resource.labels.subscription_id', 'gcp.resource.labels.url_map_name', 'gcp.resource.labels.backend_target_name'], k), ResourceAttributes) AS Resource,
+          Attributes,
+          sum(Value) AS Total,
+          count() AS Samples,
+          uniqIfState(toDateTime(TimeUnix), Attributes['gcp.metric.labels.database'] != '') AS DatabaseMinutes,
+          RetentionDays
+        FROM metrics_gauge
+        WHERE startsWith(MetricName, 'gcp.') AND NOT startsWith(MetricName, 'gcp.cloud_sql.query.statement.')
+        GROUP BY OrgId, MetricType, MetricName, Hour, ServiceName, Resource, Attributes, RetentionDays;
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS gcp_metrics_hourly_sum_mv TO gcp_metrics_hourly AS
+SELECT
+          OrgId,
+          'sum' AS MetricType,
+          MetricName,
+          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
+          ServiceName,
+          mapFilter((k, v) -> has(['service.name', 'cloud.account.id', 'cloud.region', 'k8s.container.name', 'k8s.namespace.name', 'k8s.cluster.name', 'gcp.resource.labels.location', 'host.name', 'cloud.availability_zone', 'gcp.resource.labels.database_id', 'gcp.resource.labels.subscription_id', 'gcp.resource.labels.url_map_name', 'gcp.resource.labels.backend_target_name'], k), ResourceAttributes) AS Resource,
+          Attributes,
+          sum(Value) AS Total,
+          count() AS Samples,
+          uniqIfState(toDateTime(TimeUnix), Attributes['gcp.metric.labels.database'] != '') AS DatabaseMinutes,
+          RetentionDays
+        FROM metrics_sum
+        WHERE startsWith(MetricName, 'gcp.') AND NOT startsWith(MetricName, 'gcp.cloud_sql.query.statement.')
+        GROUP BY OrgId, MetricType, MetricName, Hour, ServiceName, Resource, Attributes, RetentionDays;
-- === v83 ===
-- @@ 2,1
+-- projectRevision: 49f2e03d7e7255f02cf0b508341b41912d1ff8026ec8c317f633bda04f993c3d
-- @@ 322,1
+    UserId String DEFAULT '',
+    PreviousFingerprintHash UInt64 DEFAULT 0
-- @@ 1979,1
+          if(SpanAttributes['user.id'] != '', SpanAttributes['user.id'], SpanAttributes['enduser.id']) AS UserId,
+          _prevHash AS PreviousFingerprintHash
-- @@ 1997,0
+          if(position(_exType, '/') > 0 AND _prevMsgSig != '', 1, 3) AS _prevMaxFrames,
+          arraySlice(if(length(_prevAppFrames) > 0, _prevAppFrames, _prevDistinctFrames), 1, _prevMaxFrames) AS _prevTopFrames,
-- @@ 1999,0
+          arrayStringConcat(_prevTopFrames, '\n') AS _prevFpFrames,
-- @@ 2006,0
+          multiIf(
+            (_customFp != '' AND NOT _customExtends) OR _spanKeyed,
+            _hash,
+            _customExtends AND _customExtension != '',
+            cityHash64(OrgId, ServiceName, _exType, _prevFpFrames, _prevMsgSig, 'fp4', 'maple.fingerprint', _customExtension),
+            cityHash64(OrgId, ServiceName, _exType, _prevFpFrames, _prevMsgSig, 'fp4')
+          ) AS _prevHash,
-- @@ 2039,0
+            _ei > 0 AND StatusMessage = '', '',
+            _isJsonObj, _jsonSig,
+            substringUTF8(
+              replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(substringUTF8(_msgText, 1, 1000), '\\x1b\\[[0-9;]*m', ''), '^((\\[Error\\]|[\\s\\S]*?DB::Exception:)[\\s\\S]*?)( [Ii]n scope | [Ww]hile processing )[\\s\\S]*', '\\1'), 'RouteNotFound \\(([A-Z]+) [^ \\t\\r\\n]*\\)?', 'RouteNotFound (\\1 PATH)'), '^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) /[^ \\t\\r\\n]* not found([\\r\\n]|$)', '\\1 PATH not found\\2'), '\\bCannot (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) /[^ \\t\\r\\n]*', 'Cannot \\1 PATH'), '\\bRoute (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS):/[^ \\t\\r\\n]* not found', 'Route \\1:PATH not found'), 'No route found for "([A-Z]+) [^"\\r\\n]*"', 'No route found for "\\1 PATH"'), '(^|[ \\t\\r\\n\'"(`=])~/[^ \'"`:,)]*', '\\1PATH'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '(^|[ \\t\\r\\n\'"(`=])/(tmp|var|srv|private|opt|mnt|data|Volumes|System|app|work|run|Users/[^/ \\t\\r\\n\'"`:,)]+|home/[^/ \\t\\r\\n\'"`:,)]+)([/.][^ \\t\\r\\n\'"`:,)]*)?([ \\t\\r\\n\'"`:,)]|$)', '\\1PATH\\4'), '\\b[a-z]{2,8}_[a-z]*[A-Z0-9][A-Za-z0-9]{8,}\\b', 'ID'), '\\b[0-9A-HJKMNP-TV-Z]{26}\\b', 'ID'), '\\b(HTTP|[Ss]tatus_?[Cc]ode|[Ss]tatus|returned|code|failed|failed with)(:? ?|=)([1-4][0-9][0-9]|500)\\b', '\\1\\2§\\3'), '\\b(HTTP|[Ss]tatus_?[Cc]ode|[Ss]tatus|returned|code|failed|failed with)(:? ?|=)5(0[1-9]|[1-9][0-9])\\b', '\\1\\2§5xx'), '(^|[^§0-9A-Za-z_.])([1-4][0-9][0-9]|500) (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) ', '\\1§\\2 \\3 '), '(^|[^§0-9A-Za-z_.])5(0[1-9]|[1-9][0-9]) (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) ', '\\1§5xx \\3 '), '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', 'EMAIL'), 'https?://[^/ )"]+', ''), '/[^/? \\t\\r\\n\'"`:,)]*[~@%$][^/? \\t\\r\\n\'"`:,)]*', '/#'), '\'[^\' ]*([.][.][.]|[*]{3,})[^\' ]*\'', '\'#\''), '"[^" ]*([.][.][.]|[*]{3,})[^" ]*"', '"#"'), '/(Users|home)/[^/ ]+', '/~'), '[?][A-Za-z0-9_]+=[^ )"]*', '?#'), '\'[^\' ]*/[^\' ]*\'|\'[^\' ]{25,}\'', '\'#\''), '"[^" ]*/[^" ]*"|"[^" ]{25,}"', '"#"'), '`[^` ]*/[^` ]*`|`[^` ]{25,}`', '`#`'), '(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{20,})', '\\1⟦\\2⟧'), '⟦([^⟧0-9]*)⟧', '\\1'), '⟦([^⟧A-Z]*)⟧', '\\1'), '⟦([^⟧a-z]*)⟧', '\\1'), '⟦[^⟧]*⟧', '#'), '(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{10,})', '\\1⟦\\2⟧'), '⟦([^⟧]*[_-][^⟧]*)⟧', '\\1'), '⟦(0[xX][0-9a-fA-F]*)⟧', '\\1'), '⟦([^⟧]*[a-z][^⟧]*[A-Z][^⟧]*)⟧', '\\1'), '⟦([^⟧]*[A-Z][^⟧]*[a-z][^⟧]*)⟧', '\\1'), '⟦[^⟧]*[0-9][A-Za-z]+[0-9]+[A-Za-z]+[0-9][^⟧]*⟧', '#'), '⟦([^⟧]*)⟧', '\\1'), '(§[1-4][0-9][0-9]|§500|§5xx)|[0-9a-fA-F-]{6,}|[0-9]+', '\\1#'), '§([1-4][0-9][0-9]|500|5xx)#', '\\1'),
+              1, 120
+            )
+          ) AS _prevMsgSig,
+          multiIf(
-- @@ 2059,1
+          arrayFilter(frame -> NOT match(frame, '(^|[ \\t("@/])(node_modules|site-packages|dist-packages|gems|pkg/mod)/|/python#/|/ruby/#/|/usr/local/go/src/|/rustc/|\\.cargo/registry/|^[ \\t]*at (java|javax|jdk|sun|kotlin|kotlinx|scala)\\.'), _distinctFrames) AS _appFrames,
+          arrayFilter((frame, i) -> i = 1 OR frame != _prevNormFrames[i - 1], _prevNormFrames, arrayEnumerate(_prevNormFrames)) AS _prevDistinctFrames,
+          arrayFilter(frame -> NOT match(frame, '(^|[ \\t("@/])(node_modules|site-packages|dist-packages|gems|pkg/mod)/|/python#/|/ruby/#/|/usr/local/go/src/|/rustc/|\\.cargo/registry/|^[ \\t]*at (java|javax|jdk|sun|kotlin|kotlinx|scala)\\.'), _prevDistinctFrames) AS _prevAppFrames
-- @@ 2074,0
+          _ei,
-- @@ 2113,1
+          ) AS _normFrames,
+          arrayMap(
+            line -> replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(line, '@v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*', '@#'), '\\(index [0-9]+\\)', '(index #)'), 'file:///bundle/', ''), 'https?://[^/ )]+', ''), '(^|[ \\t("@])(file://)?([/.][^ \\t()"]*)?/(node_modules|site-packages|dist-packages|gems|pkg/mod)/', '\\1\\4/'), '([/-])v?[0-9]+\\.[0-9]+\\.[0-9]+[^/ )]*/', '\\1#/'), '(/python)[0-9]+\\.[0-9]+/', '\\1#/'), '(/\\$bunfs|[A-Z]:/~BUN)/root/', ''), '(\\$\\$Lambda|\\$Proxy|jdk\\.proxy|Generated[A-Za-z]*Accessor)\\$?[0-9]+', '\\1'), '(\\$(HibernateProxy|ByteBuddy|MockitoMock))\\$[A-Za-z0-9]+', '\\1'), '(-[A-Za-z0-9_-]{8})+\\.js', '.js'), '(-[A-Za-z0-9_-]{8})+\\.css', '.css'), '(/_astro/[^/ ).]+)\\.[A-Za-z0-9_-]{8}\\.js', '\\1.js'), ':[0-9]+|line [0-9]+|0x[0-9a-fA-F]+|[0-9a-fA-F]{8,}|[0-9]{6,}', ''),
+            arraySlice(
+              if(match(_prevFrameLines[1], '^[ \\t]*File "'), arrayReverse(_prevFrameLines), _prevFrameLines),
+              1, 10
+            )
+          ) AS _prevNormFrames
-- @@ 2128,0
+          _ei,
-- @@ 2153,1
+          ) AS _frameLines,
+          arrayFilter(
+            line -> match(line, '^[ \\t]*at |^[ \\t]*File "|^[ \\t]+from [^ ]+:[0-9]+|^[^ \\t@{"\\[]+@[^ \\t]*:[0-9]+|^[ \\t]*[^ \\t@{"\\[]*@([a-z][a-z0-9+.-]*:)?/[^ \\t]*:[0-9]+|^[ \\t]+[^ \\t]+\\.(go|rs):[0-9]+|^[0-9]+ +\\S.* +0x[0-9a-fA-F]+')
+              AND position(line, '(definition)') = 0
+              AND NOT match(line, '^[ \\t]*at \\[')
+              AND NOT match(line, '^[ \\t]*at ([^(:]|:[^0-9])*:?$')
+              AND NOT match(line, '^[ \\t]*at ([^(]* \\()?(<anonymous>\\)?$|native(:|\\)|$)|node:|ext:)'),
+            splitByChar('\n', _exStack)
+          ) AS _prevFrameLines
-- === v84 ===
-- @@ 2,1
+-- projectRevision: f00cc98b64e87bed5cbadfa055ec098ba5195339ecff5657873b038d25bea2af
-- @@ 1731,1
+CREATE MATERIALIZED VIEW IF NOT EXISTS error_events_by_time_cascade_mv TO error_events_by_time AS
-- @@ 1734,19
-- @@ 1758,0
+          DeploymentEnv,
+          ExceptionType,
+          ExceptionMessage,
+          ExceptionStacktrace,
+          TopFrame,
+          FingerprintHash,
-- @@ 1760,201
+          ErrorLabel,
+          ServiceVersion,
+          UserId
+        FROM error_events;
-- @@ 2231,1
+CREATE MATERIALIZED VIEW IF NOT EXISTS error_fingerprint_lineage_cascade_mv TO error_fingerprint_lineage AS
-- @@ 2234,181
+          toStartOfMinute(Timestamp) AS Minute,
+          FingerprintHash,
+          PreviousFingerprintHash
+        FROM error_events
+        WHERE PreviousFingerprintHash != 0 AND PreviousFingerprintHash != FingerprintHash;
-- === v85 ===
-- @@ 2,1
+-- projectRevision: 7d5fba4cac6bccd416dd422719275462623d41c869a56a710a65b17942d95a20
-- @@ 1293,0
+CREATE TABLE IF NOT EXISTS span_calls_hourly (
+    OrgId LowCardinality(String),
+    MetricName LowCardinality(String),
+    Hour DateTime,
+    ServiceName LowCardinality(String),
+    ServiceNamespace LowCardinality(String),
+    SpanKind LowCardinality(String),
+    ScopeHash UInt64,
+    AttributesHash UInt64,
+    ResourceHash UInt64,
+    IsDelta UInt8,
+    CounterStart DateTime64(9),
+    FirstValue AggregateFunction(argMin, Float64, DateTime64(9)),
+    LastValue AggregateFunction(argMax, Float64, DateTime64(9)),
+    Peak SimpleAggregateFunction(max, Float64),
+    Total SimpleAggregateFunction(sum, Float64),
+    Samples SimpleAggregateFunction(sum, UInt64),
+    FirstSeen SimpleAggregateFunction(min, DateTime64(9)),
+    LastSeen SimpleAggregateFunction(max, DateTime64(9)),
+    RetentionDays UInt16 DEFAULT 90
+)
+ENGINE = AggregatingMergeTree
+PARTITION BY toDate(Hour)
+ORDER BY (OrgId, MetricName, Hour, ServiceName, ServiceNamespace, SpanKind, ScopeHash, AttributesHash, ResourceHash, IsDelta, CounterStart, RetentionDays)
+TTL toDate(Hour) + INTERVAL 90 DAY;
+
-- @@ 3306,0
+
+CREATE MATERIALIZED VIEW IF NOT EXISTS span_calls_hourly_mv TO span_calls_hourly AS
+SELECT
+          OrgId,
+          MetricName,
+          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
+          ServiceName,
+          ResourceAttributes['service.namespace'] AS ServiceNamespace,
+          Attributes['span.kind'] AS SpanKind,
+          cityHash64(ScopeName, ScopeVersion) AS ScopeHash,
+          cityHash64(mapKeys(Attributes), mapValues(Attributes)) AS AttributesHash,
+          cityHash64(mapKeys(ResourceAttributes), mapValues(ResourceAttributes)) AS ResourceHash,
+          toUInt8(AggregationTemporality = 1) AS IsDelta,
+          if(AggregationTemporality = 1, toDateTime64(0, 9), StartTimeUnix) AS CounterStart,
+          argMinState(Value, TimeUnix) AS FirstValue,
+          argMaxState(Value, TimeUnix) AS LastValue,
+          max(Value) AS Peak,
+          sum(Value) AS Total,
+          count() AS Samples,
+          min(TimeUnix) AS FirstSeen,
+          max(TimeUnix) AS LastSeen,
+          RetentionDays
+        FROM metrics_sum
+        WHERE MetricName IN ('traces.span.metrics.calls', 'span.metrics.calls', 'calls') AND bitAnd(Flags, 1) = 0
+        GROUP BY OrgId, MetricName, Hour, ServiceName, ServiceNamespace, SpanKind, ScopeHash, AttributesHash, ResourceHash, IsDelta, CounterStart, RetentionDays;

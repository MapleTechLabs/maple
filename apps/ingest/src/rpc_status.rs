//! `google.rpc.Status` and the one detail the gateway attaches to it, `RetryInfo`.
//! OTLP names both: `Status` is the body of an OTLP/HTTP error and gRPC's
//! `grpc-status-details-bin`, and `RetryInfo` is what makes a throttle retryable.
//! Declared by hand, since four small messages do not earn a generated crate.

/// `google.rpc.Status`.
#[derive(Clone, PartialEq, Eq, prost::Message)]
pub struct Status {
    /// A `google.rpc.Code`, which gRPC's status codes are.
    #[prost(int32, tag = "1")]
    pub code: i32,
    #[prost(string, tag = "2")]
    pub message: String,
    #[prost(message, repeated, tag = "3")]
    pub details: Vec<Any>,
}

/// `google.protobuf.Any`.
#[derive(Clone, PartialEq, Eq, prost::Message)]
pub struct Any {
    #[prost(string, tag = "1")]
    pub type_url: String,
    #[prost(bytes = "vec", tag = "2")]
    pub value: Vec<u8>,
}

/// `google.rpc.RetryInfo`.
#[derive(Clone, Copy, PartialEq, Eq, prost::Message)]
pub struct RetryInfo {
    #[prost(message, optional, tag = "1")]
    pub retry_delay: Option<Duration>,
}

/// `google.protobuf.Duration`.
#[derive(Clone, Copy, PartialEq, Eq, prost::Message)]
pub struct Duration {
    #[prost(int64, tag = "1")]
    pub seconds: i64,
    #[prost(int32, tag = "2")]
    pub nanos: i32,
}

pub const RETRY_INFO_TYPE_URL: &str = "type.googleapis.com/google.rpc.RetryInfo";

impl Status {
    pub fn new(code: i32, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            details: Vec::new(),
        }
    }

    /// Adds a `RetryInfo` telling the sender to resend after `seconds`.
    #[must_use]
    pub fn with_retry_delay(mut self, seconds: u64) -> Self {
        let retry_info = RetryInfo {
            retry_delay: Some(Duration {
                seconds: i64::try_from(seconds).unwrap_or(i64::MAX),
                nanos: 0,
            }),
        };
        self.details.push(Any {
            type_url: RETRY_INFO_TYPE_URL.to_owned(),
            value: prost::Message::encode_to_vec(&retry_info),
        });
        self
    }

    /// The delay of the first `RetryInfo` detail, in whole seconds.
    pub fn retry_delay_seconds(&self) -> Option<i64> {
        self.details
            .iter()
            .filter(|detail| detail.type_url == RETRY_INFO_TYPE_URL)
            .find_map(|detail| {
                let info: RetryInfo = prost::Message::decode(detail.value.as_slice()).ok()?;
                Some(info.retry_delay?.seconds)
            })
    }

    /// The proto3 JSON form of `details`: each `Any` as its message with an `@type`.
    pub fn details_json(&self) -> Vec<serde_json::Value> {
        self.retry_delay_seconds()
            .map(|seconds| {
                serde_json::json!({
                    "@type": RETRY_INFO_TYPE_URL,
                    "retryDelay": format!("{seconds}s"),
                })
            })
            .into_iter()
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use prost::Message as _;

    /// The bytes are the wire contract: field numbers and types as googleapis
    /// declares them, checked against a hand-assembled encoding.
    #[test]
    fn status_with_retry_info_encodes_as_googleapis_declares_it() {
        let status = Status::new(8, "slow down").with_retry_delay(2);
        let retry_info = [0x0a, 0x02, 0x08, 0x02];
        let mut any = vec![0x0a, RETRY_INFO_TYPE_URL.len() as u8];
        any.extend_from_slice(RETRY_INFO_TYPE_URL.as_bytes());
        any.extend_from_slice(&[0x12, retry_info.len() as u8]);
        any.extend_from_slice(&retry_info);
        let mut expected = vec![0x08, 0x08, 0x12, 0x09];
        expected.extend_from_slice(b"slow down");
        expected.extend_from_slice(&[0x1a, any.len() as u8]);
        expected.extend_from_slice(&any);
        assert_eq!(status.encode_to_vec(), expected);

        let decoded = Status::decode(expected.as_slice()).unwrap();
        assert_eq!(decoded.retry_delay_seconds(), Some(2));
        assert_eq!(
            decoded.details_json(),
            vec![serde_json::json!({"@type": RETRY_INFO_TYPE_URL, "retryDelay": "2s"})]
        );
    }

    #[test]
    fn a_status_without_details_has_no_retry_delay() {
        let status = Status::new(3, "bad request");
        assert_eq!(status.retry_delay_seconds(), None);
        assert!(status.details_json().is_empty());
    }
}

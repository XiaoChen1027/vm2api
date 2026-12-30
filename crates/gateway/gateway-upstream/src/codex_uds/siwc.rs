//! Public Responses requests use the SIWC grant and the slot's own exit.
use super::*;
use crate::api_direct::SelectedSubKey;
use serde_json::Value;

#[async_trait::async_trait]
pub trait SiwcProvider: Send + Sync {
    async fn authorize(
        &self,
        vm: &VmRuntimeRecord,
        rejected: Option<&str>,
    ) -> Result<SelectedSubKey, GatewayError>;
}

pub(crate) fn use_siwc_for_request(vm: &VmRuntimeRecord, headers: &HeaderMap) -> bool {
    if !vm.use_siwc {
        return false;
    }
    let ua = headers
        .get(http::header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_ascii_lowercase();
    ![
        "codex-desktop",
        "codex desktop",
        "codex-rs",
        "codex_cli_rs",
        "codex-tui",
        "codex_exec",
        "codex-acp",
        "codex_acp",
    ]
    .iter()
    .any(|name| ua.contains(name))
}

fn prepare_body(payload: &mut CodexOAuthPayload) -> Result<Bytes, GatewayError> {
    let mut body = match payload.raw_passthrough.take() {
        Some(raw) => Value::Object(raw),
        None => serde_json::to_value(&*payload)
            .map_err(|_| GatewayError::Upstream("SIWC request encoding failed".into()))?,
    };
    let obj = body
        .as_object_mut()
        .ok_or_else(|| GatewayError::Upstream("invalid SIWC request".into()))?;
    for field in [
        "prompt_cache_retention",
        "prompt_cache_options",
        "max_completion_tokens",
        "temperature",
        "client_metadata",
        "generate",
        "safety_identifier",
    ] {
        obj.remove(field);
    }
    if let Some(mut options) = obj.remove("stream_options")
        && let Some(delivery) = options.get_mut("reasoning_summary_delivery")
    {
        obj.insert(
            "stream_options".into(),
            serde_json::json!({"reasoning_summary_delivery": delivery.take()}),
        );
    }
    if obj
        .get("instructions")
        .and_then(Value::as_str)
        .is_some_and(|s| s.trim().is_empty())
    {
        obj.remove("instructions");
    }
    let mut effort = None;
    if let Some(items) = obj.get_mut("input").and_then(Value::as_array_mut) {
        items.retain(|item| {
            if item["type"] != "configuration_update" {
                return true;
            }
            if let Some(value) = item["reasoning"]["effort"]
                .as_str()
                .filter(|v| !v.trim().is_empty())
            {
                effort = Some(value.trim().to_ascii_lowercase());
            }
            false
        });
    }
    if let Some(effort) = effort {
        let reasoning = obj
            .entry("reasoning")
            .or_insert_with(|| serde_json::json!({}));
        if reasoning.is_object() {
            reasoning["effort"] = Value::String(effort);
        }
    }
    obj.insert("stream".into(), true.into());
    obj.insert("store".into(), false.into());
    // Keep the redacted request capture consistent with the actual wire body.
    payload.raw_passthrough = Some(std::mem::take(obj));
    serde_json::to_vec(payload)
        .map(Bytes::from)
        .map_err(|_| GatewayError::Upstream("SIWC request encoding failed".into()))
}

impl CodexUdsClient {
    pub(crate) async fn dispatch_siwc(
        &self,
        vm: &VmRuntimeRecord,
        envelope: &mut CodexKernelEnvelope,
        owner: Option<&CodexResponseOwner>,
        file: Option<&CodexFileOwnership>,
        first_byte_timeout: Duration,
        idle_timeout: Duration,
    ) -> Result<CodexUpstreamResponse, GatewayError> {
        self.verify_response_owner(vm, owner, None)?;
        self.verify_file_owner(vm, file, None)?;
        let provider = self
            .siwc
            .get()
            .ok_or_else(|| GatewayError::Upstream("SIWC provider unavailable".into()))?;
        let body = prepare_body(&mut envelope.body)?;
        envelope.account = None;
        envelope.headers.clear();
        envelope
            .headers
            .insert("accept".into(), "text/event-stream".into());
        envelope.headers.insert(
            "user-agent".into(),
            format!(
                "vm2api ({}; {})",
                std::env::consts::OS,
                std::env::consts::ARCH
            ),
        );
        if let Some(id) = &envelope.session.session_id {
            envelope.headers.insert("session_id".into(), id.clone());
            envelope
                .headers
                .insert("x-client-request-id".into(), id.clone());
        }
        let base_url = "https://api.openai.com";
        #[cfg(test)]
        let base_url = if vm.dataplane == "http_mock" {
            vm.proxy_url.as_deref().unwrap()
        } else {
            base_url
        };
        let endpoint = ApiEndpointRecord {
            id: format!("siwc:{}", vm.vm_id).into(),
            base_url: base_url.into(),
            protocol: "openai_responses".into(),
            headers: envelope.headers.clone(),
            ..Default::default()
        };
        let mut key = provider.authorize(vm, None).await?;
        for attempt in 0..2 {
            let mut response = self
                .http_bridge
                .dispatch_typed_http_with_selected_key(
                    &endpoint,
                    "/v1/responses",
                    envelope.body.model.clone(),
                    body.clone(),
                    HeaderMap::new(),
                    UpstreamTlsMode::Default,
                    first_byte_timeout,
                    idle_timeout,
                    &key,
                )
                .await?;
            if response.status == StatusCode::UNAUTHORIZED && attempt == 0 {
                drop(response);
                key = provider.authorize(vm, Some(&key.api_key)).await?;
                continue;
            }
            // Never apply the Codex kernel's grant-revocation policy to a SIWC rejection.
            if matches!(
                response.status,
                StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
            ) {
                return Err(GatewayError::Upstream(format!(
                    "SIWC authorization rejected ({})",
                    response.status
                )));
            }
            // SIWC always requests a stream, but /v1/responses can omit its media type.
            if response.status == StatusCode::OK {
                response
                    .headers
                    .entry(CONTENT_TYPE)
                    .or_insert(HeaderValue::from_static("text/event-stream"));
            }
            response
                .headers
                .insert("x-codex-transport", HeaderValue::from_static("http-sse"));
            return Ok(CodexUpstreamResponse {
                status: response.status,
                headers: response.headers,
                body: CodexBodyStream::Http(response.body),
            });
        }
        unreachable!()
    }
}

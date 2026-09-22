use serde_json::Value;

/// How we identify ourselves to upstream providers. OpenCode Go asks clients not to
/// masquerade as a generic SDK / HTTP-library name.
const APP_USER_AGENT: &str = concat!("botbowl/", env!("CARGO_PKG_VERSION"));

/// Fallback `x-opencode-session` value used when the frontend doesn't supply one.
/// Deterministic hash of the model + system prompt, so it stays stable for the whole
/// conversation instead of changing on every request.
fn fallback_session_id(model: &str, messages: &[Value]) -> String {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    model.hash(&mut hasher);
    if let Some(system) = messages.first() {
        system
            .get("content")
            .and_then(|c| c.as_str())
            .unwrap_or("")
            .hash(&mut hasher);
    }
    format!("botbowl-{:016x}", hasher.finish())
}

/// Tauri command: call an OpenAI-compatible chat completions endpoint.
/// Rust does this server-side — no CORS, no proxy. The API key never touches the browser.
#[tauri::command]
pub async fn llm_chat(
    endpoint: String,
    api_key: String,
    model: String,
    messages: Vec<Value>,
    openrouter_provider: Option<String>,
    openrouter_allow_fallbacks: Option<bool>,
    session_id: Option<String>,
) -> Result<String, String> {
    // Build the URL: {endpoint}/chat/completions
    // Strip trailing slash from endpoint to avoid double slash
    let base = endpoint.trim_end_matches('/');
    let url = format!("{}/chat/completions", base);

    // Per-conversation session id for endpoints that need session affinity
    // (see the x-opencode-session header block below). Computed here, before
    // `model`/`messages` are moved into the request body.
    let session = session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| fallback_session_id(&model, &messages));

    let mut body = serde_json::json!({
        "model": model,
        "messages": messages,
        "temperature": 0.8,
        "max_tokens": 400,
    });

    // OpenRouter: route to specific upstream provider(s) via provider.order
    // https://openrouter.ai/docs/guides/routing/provider-selection
    if base.contains("openrouter.ai") {
        if let Some(ref prov) = openrouter_provider {
            let slugs: Vec<String> = prov
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            if !slugs.is_empty() {
                let allow = openrouter_allow_fallbacks.unwrap_or(false);
                body["provider"] = serde_json::json!({
                    "order": slugs,
                    "allow_fallbacks": allow,
                });
            }
        }
    }

    // Per-request timeout so a stalled endpoint can't hang the async task
    // forever. Kept shorter than the frontend Promise.race timeout so the
    // backend fails first and returns a clean error to propagate.
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(45))
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))?;
    let mut req = client
        .post(&url)
        .header("Content-Type", "application/json")
        .json(&body);

    // Attach Authorization header if key is provided
    if !api_key.is_empty() {
        req = req.header("Authorization", format!("Bearer {}", api_key));
    }

    // OpenCode Go (https://opencode.ai/zen/go) requires a stable session id for each
    // conversation in the `x-opencode-session` header — it uses it for routing and
    // prompt-cache optimization, and rejects requests without it
    // ("Request is missing x-opencode-session and cannot be routed efficiently").
    // Its docs also ask clients to identify themselves with their own user agent
    // rather than a generic SDK / HTTP-library name.
    // https://opencode.ai/docs/go/#where-can-i-use-it
    if base.contains("opencode.ai") {
        req = req
            .header("x-opencode-session", session.as_str())
            .header("User-Agent", APP_USER_AGENT);
    }

    let response = req
        .send()
        .await
        .map_err(|e| format!("HTTP request failed: {}", e))?;

    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|e| format!("Failed to read response body: {}", e))?;

    if !status.is_success() {
        // Try to extract error message from JSON, fallback to raw text
        let err_msg = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|v| {
                v.get("error")
                    .and_then(|e| e.get("message"))
                    .and_then(|m| m.as_str())
                    .map(|s| s.to_string())
            })
            .unwrap_or_else(|| {
                // Truncate long error bodies
                if text.len() > 300 {
                    format!("{}... (status {})", &text[..300], status)
                } else {
                    format!("{} (status {})", text, status)
                }
            });
        return Err(err_msg);
    }

    // Parse the response JSON and robustly extract the text content.
    // Handles: plain string content, OpenAI block-array content, and
    // reasoning models where the final answer lives in reasoning/content fields.
    let json: Value = serde_json::from_str(&text)
        .map_err(|e| format!("Failed to parse JSON response: {}", e))?;

    let choice = json
        .get("choices")
        .and_then(|c| c.get(0))
        .or(json.get("message"));

    let message = choice.and_then(|c| {
        c.get("message")
            .or_else(|| c.get("delta"))
            .or_else(|| Some(c))
    });

    // Extract a text string from a content value that may be:
    //   - a plain string        -> "move 3"
    //   - an array of blocks    -> [{type:"text",text:"move 3"}]
    //   - missing / null        -> fall through to reasoning fields
    fn extract_text(v: &Value) -> Option<String> {
        match v {
            Value::String(s) => {
                if s.trim().is_empty() {
                    None
                } else {
                    Some(s.clone())
                }
            }
            Value::Array(arr) => {
                let mut out = String::new();
                for item in arr {
                    if let Some(t) = item.get("text").and_then(|t| t.as_str()) {
                        out.push_str(t);
                    }
                }
                if out.trim().is_empty() {
                    None
                } else {
                    Some(out)
                }
            }
            _ => None,
        }
    }

    let content = message
        .and_then(|m| m.get("content"))
        .and_then(extract_text)
        // Fallback: some models put the answer only in reasoning fields.
        .or_else(|| {
            message
                .and_then(|m| m.get("reasoning_content"))
                .and_then(extract_text)
        })
        .or_else(|| {
            message
                .and_then(|m| m.get("reasoning"))
                .and_then(extract_text)
        });
    // Introduce `text` here to satisfy borrow checker (we use it below unconditionally).
    let _ = &text;

    content.ok_or_else(|| {
        let snippet = if text.len() > 240 {
            format!("{}...", &text[..240])
        } else {
            text.clone()
        };
        format!("No usable content in response: {}", snippet)
    })
}

/// List OpenRouter upstream providers (endpoints) for a model.
/// GET /api/v1/models/{author}/{slug}/endpoints
#[tauri::command]
pub async fn openrouter_endpoints(model: String, api_key: String) -> Result<String, String> {
    let model = model.trim();
    let parts: Vec<&str> = model.splitn(2, '/').collect();
    if parts.len() != 2 || parts[0].is_empty() || parts[1].is_empty() {
        return Err(
            "Model must be author/slug (e.g. anthropic/claude-sonnet-4)".into(),
        );
    }

    let url = format!(
        "https://openrouter.ai/api/v1/models/{}/{}/endpoints",
        parts[0], parts[1]
    );

    let client = reqwest::Client::new();
    let mut req = client.get(&url).header("Content-Type", "application/json");
    if !api_key.is_empty() {
        req = req.header("Authorization", format!("Bearer {}", api_key));
    }

    let resp = req
        .send()
        .await
        .map_err(|e| format!("Request failed: {}", e))?;

    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("Failed to read response: {}", e))?;

    if !status.is_success() {
        return Err(format!("HTTP {}: {}", status, text));
    }

    Ok(text)
}

use serde_json::Value;

/// Tauri command: call an OpenAI-compatible chat completions endpoint.
/// Rust does this server-side — no CORS, no proxy. The API key never touches the browser.
#[tauri::command]
pub async fn llm_chat(
    endpoint: String,
    api_key: String,
    model: String,
    messages: Vec<Value>,
) -> Result<String, String> {
    // Build the URL: {endpoint}/chat/completions
    // Strip trailing slash from endpoint to avoid double slash
    let base = endpoint.trim_end_matches('/');
    let url = format!("{}/chat/completions", base);

    // NOTE: some reasoning models (OpenRouter) fill response_format/reasoning first.
    // request_body is built with max_tokens high enough to also get the final answer.
    let body = serde_json::json!({
        "model": model,
        "messages": messages,
        "temperature": 0.8,
        "max_tokens": 400,
    });

    let client = reqwest::Client::new();
    let mut req = client
        .post(&url)
        .header("Content-Type", "application/json")
        .json(&body);

    // Attach Authorization header if key is provided
    if !api_key.is_empty() {
        req = req.header("Authorization", format!("Bearer {}", api_key));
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

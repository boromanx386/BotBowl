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

    let body = serde_json::json!({
        "model": model,
        "messages": messages,
        "temperature": 0.8,
        "max_tokens": 150,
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

    // Parse the response JSON and extract choices[0].message.content
    let json: Value = serde_json::from_str(&text)
        .map_err(|e| format!("Failed to parse JSON response: {}", e))?;

    let content = json
        .get("choices")
        .and_then(|c| c.get(0))
        .and_then(|c| c.get("message"))
        .and_then(|m| m.get("content"))
        .and_then(|c| c.as_str())
        .ok_or_else(|| "No content in response".to_string())?;

    Ok(content.to_string())
}

use tauri::{AppHandle, Wry};
use tauri_plugin_store::{Store, StoreExt};

/// Get the config store handle
fn get_store(app: &AppHandle<Wry>) -> Result<std::sync::Arc<Store<Wry>>, String> {
    app.store("config.json").map_err(|e| e.to_string())
}

/// Tauri command: save a key-value pair to the local config store.
/// The API key and other settings are stored locally on the user's machine — never sent anywhere.
#[tauri::command]
pub fn save_config(app: AppHandle<Wry>, key: String, value: String) -> Result<(), String> {
    let store = get_store(&app)?;
    store.set(key, serde_json::json!(value));
    store.save().map_err(|e| e.to_string())?;
    Ok(())
}

/// Tauri command: load a value from the local config store.
/// Returns None if the key doesn't exist (first run).
#[tauri::command]
pub fn load_config(app: AppHandle<Wry>, key: String) -> Result<Option<String>, String> {
    let store = get_store(&app)?;
    let value = store
        .get(&key)
        .and_then(|v| v.as_str().map(|s| s.to_string()));
    Ok(value)
}

/// Tauri command: save a match result to the local history (keeps last 50).
#[tauri::command]
pub fn save_match(app: AppHandle<Wry>, match_data: String) -> Result<(), String> {
    let store = get_store(&app)?;
    let mut history: Vec<String> = store
        .get("match-history")
        .and_then(|v| v.as_array().map(|arr| {
            arr.iter().filter_map(|e| e.as_str().map(|s| s.to_string())).collect()
        }))
        .unwrap_or_default();

    history.push(match_data);
    if history.len() > 50 {
        history = history.split_off(history.len() - 50);
    }

    store.set("match-history", serde_json::json!(history));
    store.save().map_err(|e| e.to_string())?;
    Ok(())
}

/// Tauri command: load all match history entries.
/// Returns a JSON array string of match objects.
#[tauri::command]
pub fn load_matches(app: AppHandle<Wry>) -> Result<String, String> {
    let store = get_store(&app)?;
    let history: Vec<String> = store
        .get("match-history")
        .and_then(|v| v.as_array().map(|arr| {
            arr.iter().filter_map(|e| e.as_str().map(|s| s.to_string())).collect()
        }))
        .unwrap_or_default();

    serde_json::to_string(&history).map_err(|e| e.to_string())
}

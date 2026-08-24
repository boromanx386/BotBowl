mod config;
mod llm;

use tauri_plugin_store::StoreExt;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_store::Builder::default().build())
        .invoke_handler(tauri::generate_handler![
            llm::llm_chat,
            llm::openrouter_endpoints,
            config::save_config,
            config::load_config,
            config::save_match,
            config::load_matches,
        ])
        .setup(|app| {
            // Ensure the store file exists
            let _ = app.store("config.json");
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

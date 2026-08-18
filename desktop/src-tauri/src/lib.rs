mod camera_bridge;

use camera_bridge::CameraBridgeState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(CameraBridgeState::default())
        .invoke_handler(tauri::generate_handler![
            camera_bridge::get_frame_relay_addr,
            camera_bridge::enable_system_camera,
            camera_bridge::set_camera_connected,
            camera_bridge::disable_system_camera,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

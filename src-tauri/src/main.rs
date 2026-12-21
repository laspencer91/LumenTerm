#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agents;
mod pty;
mod resources;
mod updates;
use tauri::Manager;

fn main() {
    if agents::handle_cli() {
        return;
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(agents::Listeners::default())
        .manage(pty::Sessions::default())
        .invoke_handler(tauri::generate_handler![
            pty::start_session,
            pty::write_session,
            pty::ack_session,
            pty::resize_session,
            pty::close_session,
            resources::preview_file,
            resources::open_target,
            agents::listen_replies,
            agents::stop_replies,
            updates::update_status,
            updates::check_update,
            updates::install_update,
        ])
        .build(tauri::generate_context!())
        .expect("Lumen Terminal could not start")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                app.state::<pty::Sessions>().close_all();
            }
        });
}

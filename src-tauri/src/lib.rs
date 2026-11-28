mod commands;
#[cfg(windows)]
mod fileassoc;
mod mdex;

use tauri::Manager;

/// Extract the first non-flag argument (a file path when launched via an OS
/// file association).
fn file_arg<I: Iterator<Item = String>>(args: I) -> Option<String> {
    args.skip(1).find(|a| !a.starts_with('-'))
}

pub fn run() {
        tauri::Builder::default()
        // Must stay first: routes launches from a second instance (e.g. a
        // double-clicked file while mdex is running) into this instance.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            // Every document gets its own window.
            if let Some(path) = file_arg(argv.into_iter()) {
                if let Err(error) = commands::open_window(app, path) {
                    eprintln!("cannot open a new window: {error}");
                }
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(mdex::PendingOpen::default())
        .manage(mdex::AppState::default())
        .manage(mdex::WindowCounter::default())
        .register_uri_scheme_protocol("mdexasset", commands::handle_asset_scheme)
        .invoke_handler(tauri::generate_handler![
            commands::new_document,
            commands::open_mdex,
            commands::open_in_new_window,
            commands::save_document,
            commands::import_markdown,
            commands::add_asset,
            commands::add_asset_bytes,
            commands::export_markdown,
            commands::export_html,
            commands::get_startup_file,
            commands::file_associations_registered,
            commands::register_file_associations,
            commands::unregister_file_associations,
        ])
        .on_window_event(|window, event| {
            // A closed window takes its document with it.
            if let tauri::WindowEvent::Destroyed = event {
                let app = window.app_handle();
                let label = window.label();
                app.state::<mdex::AppState>().remove(label);
                app.state::<mdex::PendingOpen>().remove(label);
            }
        })
        .setup(|app| {
            // A file path passed at launch (association double-click) is shown
            // in the main window: stash it for the frontend to consume once
            // the webview is ready.
            if let Some(path) = file_arg(std::env::args()) {
                app.state::<mdex::PendingOpen>().set("main", path);
            }
            if let Some(window) = app.get_webview_window("main") {
                commands::reveal_when_stuck(window);
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running mdex");
}

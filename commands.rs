//! Commandes de cet onglet uniquement. L’hôte vérifie la fenêtre et la sélection.
use crate::*;
use crate::plugins::Plugin;
use tauri::AppHandle;

fn dispatch(invoke: tauri::ipc::Invoke<tauri::Wry>) -> bool {
    let handle: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
        capture_files::save_pending_capture,
        capture_files::save_pending_capture_file,
        capture_files::read_pending_capture,
        capture_files::pending_capture_file_info,
        capture_files::capture_file_info,
        capture_files::read_capture_file_chunk,
        capture_files::sha256_capture_file,
        capture_files::delete_capture_file,
        capture_files::delete_pending_capture,
        library::library_config,
        library::library_pick_folder,
        library::library_set_folder,
        library::library_list,
        library::library_save_image,
        library::library_save_video,
        library::library_update_entry,
        library::library_replace_image,
        library::library_delete_entry,
        library::library_read_image,
        library::library_copy_image,
        media::library_compress,
        media::library_compress_cancel,
        media::library_compress_commit,
        media::library_compress_discard,
        media::video_edit_render,
        clipboard::copy_file_to_clipboard,
        library::library_import_legacy,
        library::migrate::import_dendro_library,
        library::open_library_folder,
        capture_files::save_capture_as,
        capture_files::reveal_in_folder,
        capture_files::reveal_pending_capture,
        credentials::ensure_device_keypair,
        credentials::sign_challenge,
        google_drive::google_drive_status,
        google_drive::google_drive_link,
        google_drive::google_drive_unlink,
        google_drive::google_drive_upload_capture,
        google_drive::google_drive_update_capture_ocr,
        discord::discord_status,
        discord::discord_begin_pairing,
        discord::discord_wait_pairing,
        discord::discord_cancel_pairing,
        discord::discord_unlink,
        discord::discord_send_capture,
        discord::discord_update_capture_ocr,
        capture::capture_monitor_previews,
        capture::monitor_at_point,
        capture::capture_display,
        capture::native_area_capture,
        capture::select_area_region,
        capture::cancel_area_selection,
        recording::start_video_recording,
        recording::set_video_recording_paused,
        recording::set_video_recording_audio_muted,
        recording::stop_video_recording,
        recording::cancel_video_recording,
        media::export_video_gif,
        clipboard::copy_png_to_clipboard,
        system::active_window_context,
    ];
    handle(invoke)
}

fn setup(app: &AppHandle) {
    library::allow_library_asset_dirs(app);
    if let Ok(paths) = library::LibraryPaths::of(app) {
        paths.clear_compress_dir();
    }
}

pub static CAPTURE: Plugin = Plugin {
    dispatch: Some(dispatch),
    setup: Some(setup),
    web: plugins::web::CAPTURE,
    ..Plugin::new(modules::Module::Capture, modules::CODEC)
};

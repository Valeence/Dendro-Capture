//! Google Drive uploads.
//!
//! The user supplies their own OAuth desktop client. Linking runs the installed-app flow (a
//! loopback redirect with PKCE) and keeps the refresh token in the OS credential store. Captures
//! are uploaded into one subfolder per day under a `DendroCapture` folder, and OCR text is stored
//! as indexable text so Drive search can find it.

use base64::{
    engine::general_purpose::{STANDARD as BASE64, URL_SAFE_NO_PAD},
    Engine,
};
use rand_core::{OsRng, RngCore};
use reqwest::multipart;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    borrow::Cow,
    collections::HashMap,
    io::{Read, Write},
    net::TcpListener,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};
use tauri::AppHandle;

use crate::capture_files::{media_mime_type, normalized_media_kind, safe_local_media_filename};
use crate::credentials::{self, KEYRING_GOOGLE_DRIVE_TOKEN_KEY};
use crate::library::validated_capture_source_path;
use crate::util::err;

const GOOGLE_DRIVE_FOLDER_NAME: &str = "DendroCapture";
const GOOGLE_DRIVE_SCOPE: &str = "https://www.googleapis.com/auth/drive.file openid email profile";
const GOOGLE_AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_URL: &str = "https://www.googleapis.com/oauth2/v3/userinfo";
const GOOGLE_DRIVE_API_BASE: &str = "https://www.googleapis.com/drive/v3";
const GOOGLE_DRIVE_UPLOAD_BASE: &str = "https://www.googleapis.com/upload/drive/v3";

/// Day folders already found or created, keyed by parent id and name, so later uploads do not
/// search Drive again.
static GOOGLE_DRIVE_DAY_FOLDER_CACHE: OnceLock<Mutex<HashMap<(String, String), GoogleDriveFile>>> =
    OnceLock::new();

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GoogleDriveStatus {
    configured: bool,
    linked: bool,
    has_client_secret: bool,
    client_id: Option<String>,
    email: Option<String>,
    folder_id: Option<String>,
    folder_name: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GoogleDriveLinkResult {
    email: Option<String>,
    folder_id: String,
    folder_name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GoogleDriveUploadCapture {
    filename: String,
    png_base64: Option<String>,
    file_path: Option<String>,
    media_kind: Option<String>,
    mime_type: Option<String>,
    duration_ms: Option<u64>,
    frame_rate: Option<u32>,
    has_audio: Option<bool>,
    day_folder_name: Option<String>,
    capture_id: String,
    captured_at: String,
    mode: String,
    width: u32,
    height: u32,
    display_width: u32,
    display_height: u32,
    scale_factor: f64,
    app_name: Option<String>,
    window_title: Option<String>,
    ocr_text: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GoogleDriveUploadResult {
    file_id: String,
    web_view_link: Option<String>,
    folder_view_link: Option<String>,
    ocr_indexed: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GoogleDriveOcrUpdate {
    file_id: String,
    capture_id: String,
    captured_at: String,
    mode: String,
    width: u32,
    height: u32,
    display_width: u32,
    display_height: u32,
    scale_factor: f64,
    app_name: Option<String>,
    window_title: Option<String>,
    ocr_text: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GoogleDriveOcrUpdateResult {
    ocr_indexed: bool,
}

/// What is kept in the credential store for a linked Google Drive account.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoogleDriveStoredState {
    #[serde(default)]
    client_id: String,
    #[serde(default)]
    client_secret: String,
    refresh_token: String,
    email: Option<String>,
    folder_id: String,
    folder_name: String,
}

#[derive(Debug, Deserialize)]
struct GoogleTokenResponse {
    access_token: String,
    refresh_token: Option<String>,
}

#[derive(Debug, Deserialize)]
struct GoogleUserInfo {
    email: Option<String>,
}

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct GoogleDriveFile {
    id: String,
    name: Option<String>,
    web_view_link: Option<String>,
}

#[derive(Debug, Deserialize)]
struct GoogleDriveFilesList {
    files: Vec<GoogleDriveFile>,
}

fn clean_google_client_id(client_id: &str) -> Result<String, String> {
    let clean = client_id.replace('\0', "").trim().to_string();
    if clean.is_empty() {
        return Err(
            "Paste a Google OAuth desktop client ID in Google Drive settings first".to_string(),
        );
    }
    if clean.len() > 260 {
        return Err("Google OAuth client ID is too long".to_string());
    }
    Ok(clean)
}

fn clean_google_client_secret(client_secret: &str) -> Result<String, String> {
    let clean = client_secret.replace('\0', "").trim().to_string();
    if clean.is_empty() {
        return Err(
            "Paste the Google OAuth desktop client secret in Google Drive settings first"
                .to_string(),
        );
    }
    if clean.ends_with(".apps.googleusercontent.com") {
        return Err(
            "Paste the OAuth Client Secret, not the Client ID, in the secret field".to_string(),
        );
    }
    if clean.len() > 260 {
        return Err("Google OAuth client secret is too long".to_string());
    }
    Ok(clean)
}

/// Validates a Drive file id sent by the frontend before it is put into a request URL.
fn clean_google_drive_file_id(file_id: &str) -> Result<String, String> {
    let clean = file_id.replace('\0', "").trim().to_string();
    if clean.is_empty() {
        return Err("Google Drive file id is missing".to_string());
    }
    if clean.len() > 160 {
        return Err("Google Drive file id is too long".to_string());
    }
    if !clean
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return Err("Google Drive file id contains unexpected characters".to_string());
    }
    Ok(clean)
}

fn load_google_drive_state() -> Result<Option<GoogleDriveStoredState>, String> {
    credentials::load_json(KEYRING_GOOGLE_DRIVE_TOKEN_KEY)
}

fn save_google_drive_state(state: &GoogleDriveStoredState) -> Result<(), String> {
    credentials::save_json(KEYRING_GOOGLE_DRIVE_TOKEN_KEY, state)
}

fn clear_google_drive_state() -> Result<(), String> {
    credentials::delete(KEYRING_GOOGLE_DRIVE_TOKEN_KEY)
}

fn google_drive_day_folder_cache() -> &'static Mutex<HashMap<(String, String), GoogleDriveFile>> {
    GOOGLE_DRIVE_DAY_FOLDER_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn oauth_random_urlsafe(byte_count: usize) -> String {
    let mut bytes = vec![0_u8; byte_count];
    OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Returns a PKCE code verifier and its S256 challenge.
fn oauth_pkce_pair() -> (String, String) {
    let verifier = oauth_random_urlsafe(48);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    (verifier, challenge)
}

fn decode_query_value(value: &str) -> String {
    urlencoding::decode(value)
        .map(Cow::into_owned)
        .unwrap_or_else(|_| value.to_string())
}

/// Parses the query string of a request target into decoded key/value pairs.
fn parse_oauth_query(target: &str) -> Vec<(String, String)> {
    let query = target.split_once('?').map(|(_, query)| query).unwrap_or("");
    query
        .split('&')
        .filter_map(|part| {
            if part.is_empty() {
                return None;
            }
            let (key, value) = part.split_once('=').unwrap_or((part, ""));
            Some((decode_query_value(key), decode_query_value(value)))
        })
        .collect()
}

/// Answers the browser's redirect with a short page that closes itself.
fn write_oauth_response(mut stream: std::net::TcpStream, title: &str, body: &str) {
    let html = format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>{title}</title></head><body style=\"font-family:system-ui,sans-serif;padding:32px\"><h1>{title}</h1><p>{body}</p><script>setTimeout(() => window.close(), 800);</script></body></html>"
    );
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        html.len(),
        html
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

/// Waits up to three minutes for Google's redirect on the loopback listener and returns the
/// authorization code. The listener is polled so the wait can time out, and the `state` parameter
/// has to match the one sent with the request.
fn wait_for_oauth_callback(
    listener: TcpListener,
    expected_state: String,
) -> Result<String, String> {
    listener.set_nonblocking(true).map_err(err)?;
    let started = Instant::now();
    loop {
        match listener.accept() {
            Ok((mut stream, _)) => {
                let mut buffer = [0_u8; 4096];
                let read = stream.read(&mut buffer).map_err(err)?;
                let request = String::from_utf8_lossy(&buffer[..read]);
                let request_line = request.lines().next().unwrap_or("");
                let target = request_line
                    .split_whitespace()
                    .nth(1)
                    .ok_or_else(|| "Google OAuth callback was malformed".to_string())?;
                let params = parse_oauth_query(target);
                let state = params
                    .iter()
                    .find(|(key, _)| key == "state")
                    .map(|(_, value)| value.clone())
                    .unwrap_or_default();
                if state != expected_state {
                    write_oauth_response(
                        stream,
                        "DendroCapture Google Drive",
                        "The OAuth state did not match. You can close this tab.",
                    );
                    return Err("Google OAuth state did not match".to_string());
                }
                if let Some((_, error)) = params.iter().find(|(key, _)| key == "error") {
                    write_oauth_response(
                        stream,
                        "DendroCapture Google Drive",
                        "Google Drive linking was cancelled. You can close this tab.",
                    );
                    return Err(format!("Google OAuth failed: {error}"));
                }
                let code = params
                    .iter()
                    .find(|(key, _)| key == "code")
                    .map(|(_, value)| value.clone())
                    .ok_or_else(|| {
                        "Google OAuth callback did not include an authorization code".to_string()
                    })?;
                write_oauth_response(
                    stream,
                    "DendroCapture Google Drive approval received",
                    "Return to Dendro App to finish linking Google Drive.",
                );
                return Ok(code);
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                if started.elapsed() > Duration::from_secs(180) {
                    return Err("Google Drive linking timed out".to_string());
                }
                std::thread::sleep(Duration::from_millis(80));
            }
            Err(error) => return Err(error.to_string()),
        }
    }
}

/// Reads a Google API response as JSON. An error status becomes a message that includes Google's
/// own error description when there is one.
async fn google_json<T: DeserializeOwned>(
    response: reqwest::Response,
    label: &str,
) -> Result<T, String> {
    let status = response.status();
    let text = response.text().await.map_err(err)?;
    if !status.is_success() {
        let reason = serde_json::from_str::<serde_json::Value>(&text)
            .ok()
            .and_then(|value| {
                value
                    .get("error_description")
                    .or_else(|| value.get("error"))
                    .and_then(|error| error.as_str())
                    .map(str::to_string)
            })
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| format!("Google returned HTTP {status}"));
        return Err(format!("{label} failed: {reason}"));
    }
    serde_json::from_str::<T>(&text)
        .map_err(|error| format!("{label} returned unreadable JSON: {error}"))
}

async fn exchange_google_oauth_code(
    client: &reqwest::Client,
    client_id: &str,
    client_secret: &str,
    code: &str,
    verifier: &str,
    redirect_uri: &str,
) -> Result<GoogleTokenResponse, String> {
    let response = client
        .post(GOOGLE_TOKEN_URL)
        .form(&[
            ("client_id", client_id),
            ("client_secret", client_secret),
            ("code", code),
            ("code_verifier", verifier),
            ("grant_type", "authorization_code"),
            ("redirect_uri", redirect_uri),
        ])
        .send()
        .await
        .map_err(|error| format!("Could not reach Google OAuth token endpoint: {error}"))?;
    google_json(response, "Google token exchange").await
}

async fn refresh_google_access_token(
    client: &reqwest::Client,
    client_id: &str,
    client_secret: &str,
    refresh_token: &str,
) -> Result<String, String> {
    let response = client
        .post(GOOGLE_TOKEN_URL)
        .form(&[
            ("client_id", client_id),
            ("client_secret", client_secret),
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token),
        ])
        .send()
        .await
        .map_err(|error| format!("Could not refresh Google Drive access: {error}"))?;
    let token: GoogleTokenResponse = google_json(response, "Google token refresh").await?;
    Ok(token.access_token)
}

/// Exchanges the stored refresh token for a new access token.
async fn google_drive_access_token(
    client: &reqwest::Client,
    state: &GoogleDriveStoredState,
) -> Result<String, String> {
    let client_id = clean_google_client_id(&state.client_id)?;
    let client_secret = clean_google_client_secret(&state.client_secret)
        .map_err(|_| "Google Drive was linked without a client secret. Unlink Google Drive, paste the Client ID and Client Secret, then link again.".to_string())?;
    refresh_google_access_token(client, &client_id, &client_secret, &state.refresh_token).await
}

async fn google_user_email(
    client: &reqwest::Client,
    access_token: &str,
) -> Result<Option<String>, String> {
    let response = client
        .get(GOOGLE_USERINFO_URL)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|error| format!("Could not read Google account profile: {error}"))?;
    let info: GoogleUserInfo = google_json(response, "Google account profile").await?;
    Ok(info.email)
}

async fn find_or_create_google_drive_folder(
    client: &reqwest::Client,
    access_token: &str,
) -> Result<GoogleDriveFile, String> {
    find_or_create_google_drive_folder_named(client, access_token, GOOGLE_DRIVE_FOLDER_NAME, None)
        .await
}

/// Finds or creates a subfolder, caching the result for the life of the process.
async fn find_or_create_google_drive_child_folder(
    client: &reqwest::Client,
    access_token: &str,
    parent_id: &str,
    name: &str,
) -> Result<GoogleDriveFile, String> {
    let cache_key = (parent_id.to_string(), name.to_string());
    if let Ok(cache) = google_drive_day_folder_cache().lock() {
        if let Some(folder) = cache.get(&cache_key).cloned() {
            return Ok(folder);
        }
    }

    let folder =
        find_or_create_google_drive_folder_named(client, access_token, name, Some(parent_id))
            .await?;
    if let Ok(mut cache) = google_drive_day_folder_cache().lock() {
        cache.insert(cache_key, folder.clone());
    }
    Ok(folder)
}

async fn find_or_create_google_drive_folder_named(
    client: &reqwest::Client,
    access_token: &str,
    folder_name: &str,
    parent_id: Option<&str>,
) -> Result<GoogleDriveFile, String> {
    let mut query_parts = vec![
        "mimeType='application/vnd.google-apps.folder'".to_string(),
        format!("name='{}'", drive_query_literal(folder_name)),
        "trashed=false".to_string(),
    ];
    if let Some(parent_id) = parent_id {
        query_parts.push(format!("'{}' in parents", drive_query_literal(parent_id)));
    }
    let query = query_parts.join(" and ");
    let response = client
        .get(format!("{GOOGLE_DRIVE_API_BASE}/files"))
        .bearer_auth(access_token)
        .query(&[
            ("q", query.as_str()),
            ("spaces", "drive"),
            ("fields", "files(id,name)"),
            ("pageSize", "1"),
        ])
        .send()
        .await
        .map_err(|error| format!("Could not search Google Drive folders: {error}"))?;
    let list: GoogleDriveFilesList = google_json(response, "Google Drive folder lookup").await?;
    if let Some(folder) = list.files.into_iter().next() {
        return Ok(folder);
    }

    let mut metadata = json!({
        "name": folder_name,
        "mimeType": "application/vnd.google-apps.folder"
    });
    if let Some(parent_id) = parent_id {
        metadata["parents"] = json!([parent_id]);
    }

    let response = client
        .post(format!("{GOOGLE_DRIVE_API_BASE}/files"))
        .bearer_auth(access_token)
        .query(&[("fields", "id,name")])
        .json(&metadata)
        .send()
        .await
        .map_err(|error| format!("Could not create Google Drive folder: {error}"))?;
    google_json(response, "Google Drive folder creation").await
}

/// Escapes a value for use inside a quoted string in a Drive search query.
fn drive_query_literal(value: &str) -> String {
    value.replace('\\', "\\\\").replace('\'', "\\'")
}

fn google_drive_folder_url(folder_id: &str) -> String {
    format!(
        "https://drive.google.com/drive/u/0/folders/{}",
        urlencoding::encode(folder_id)
    )
}

/// Day folder name used when the frontend does not send one, built from the `YYYY-MM-DD` prefix of
/// the capture timestamp.
fn fallback_drive_day_folder_name(captured_at: &str) -> String {
    let date = captured_at
        .get(0..10)
        .filter(|value| {
            let bytes = value.as_bytes();
            bytes.len() == 10
                && bytes[4] == b'-'
                && bytes[7] == b'-'
                && bytes
                    .iter()
                    .enumerate()
                    .all(|(index, byte)| index == 4 || index == 7 || byte.is_ascii_digit())
        })
        .unwrap_or("unknown-date");
    format!("dendrocapture-{date}")
}

fn safe_drive_folder_name(folder_name: Option<&str>, captured_at: &str) -> String {
    let candidate = folder_name
        .map(|value| value.replace('\0', " ").trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| fallback_drive_day_folder_name(captured_at));
    candidate.chars().take(120).collect()
}

/// Trims text and truncates it to at most `max_bytes` bytes on a character boundary. Returns `None`
/// when the text is empty.
fn clean_and_truncate_text(text: &str, max_bytes: usize) -> Option<String> {
    let clean = text.replace('\0', " ").trim().to_string();
    if clean.is_empty() {
        return None;
    }
    if clean.len() <= max_bytes {
        return Some(clean);
    }
    let mut truncated = String::with_capacity(max_bytes);
    for ch in clean.chars() {
        if truncated.len() + ch.len_utf8() > max_bytes {
            break;
        }
        truncated.push(ch);
    }
    Some(truncated)
}

/// Caps OCR text to the 128 KB that Drive accepts as `indexableText`.
fn truncate_indexable_text(text: &str) -> Option<String> {
    clean_and_truncate_text(text, 128 * 1024)
}

fn clean_drive_app_property(value: impl ToString, max_len: usize) -> String {
    value
        .to_string()
        .replace('\0', " ")
        .chars()
        .take(max_len)
        .collect()
}

/// Builds the Drive file description from the capture details and OCR text, kept under 24,000
/// bytes.
fn google_drive_description_parts(
    captured_at: &str,
    mode: &str,
    width: u32,
    height: u32,
    app_name: Option<&str>,
    window_title: Option<&str>,
    ocr_text: Option<&str>,
) -> String {
    let mut lines = vec![
        "DendroCapture screenshot".to_string(),
        format!("Captured at: {captured_at}"),
        format!("Mode: {mode}"),
        format!("Dimensions: {width} x {height}"),
    ];

    if let Some(app_name) = app_name.map(str::trim).filter(|value| !value.is_empty()) {
        lines.push(format!("Source app: {app_name}"));
    }

    if let Some(window_title) = window_title
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        lines.push(format!("Window title: {window_title}"));
    }

    if let Some(text) = ocr_text.and_then(|value| clean_and_truncate_text(value, 22_000)) {
        lines.push(String::new());
        lines.push("OCR text:".to_string());
        lines.push(text);
    }

    clean_and_truncate_text(&lines.join("\n"), 24_000)
        .unwrap_or_else(|| "DendroCapture screenshot".to_string())
}

fn google_drive_description(payload: &GoogleDriveUploadCapture, ocr_text: Option<&str>) -> String {
    google_drive_description_parts(
        &payload.captured_at,
        &payload.mode,
        payload.width,
        payload.height,
        payload.app_name.as_deref(),
        payload.window_title.as_deref(),
        ocr_text,
    )
}

fn google_drive_ocr_description(payload: &GoogleDriveOcrUpdate, ocr_text: Option<&str>) -> String {
    google_drive_description_parts(
        &payload.captured_at,
        &payload.mode,
        payload.width,
        payload.height,
        payload.app_name.as_deref(),
        payload.window_title.as_deref(),
        ocr_text,
    )
}

/// Reports whether Drive is configured and linked. `client_id` and `client_secret` are the values
/// currently typed in settings, which may not be saved yet.
#[tauri::command]
pub(crate) async fn google_drive_status(
    client_id: Option<String>,
    client_secret: Option<String>,
) -> Result<GoogleDriveStatus, String> {
    let state = load_google_drive_state()?;
    let input_has_client_id = client_id
        .as_deref()
        .and_then(|value| clean_google_client_id(value).ok())
        .is_some();
    let input_has_client_secret = client_secret
        .as_deref()
        .and_then(|value| clean_google_client_secret(value).ok())
        .is_some();
    let stored_has_client_id = state
        .as_ref()
        .map(|value| clean_google_client_id(&value.client_id).is_ok())
        .unwrap_or(false);
    let stored_has_client_secret = state
        .as_ref()
        .map(|value| clean_google_client_secret(&value.client_secret).is_ok())
        .unwrap_or(false);
    let has_client_secret = input_has_client_secret || stored_has_client_secret;
    let linked = state.is_some() && stored_has_client_id && stored_has_client_secret;
    let configured = (input_has_client_id && input_has_client_secret)
        || (stored_has_client_id && stored_has_client_secret);
    Ok(GoogleDriveStatus {
        configured,
        linked,
        has_client_secret,
        client_id: state.as_ref().map(|value| value.client_id.clone()),
        email: state.as_ref().and_then(|value| value.email.clone()),
        folder_id: state.as_ref().map(|value| value.folder_id.clone()),
        folder_name: state.as_ref().map(|value| value.folder_name.clone()),
    })
}

/// Links a Google account. Opens Google's consent page in the browser, waits for the redirect, then
/// creates the `DendroCapture` folder if needed and stores the refresh token.
#[tauri::command]
pub(crate) async fn google_drive_link(
    client_id: String,
    client_secret: String,
) -> Result<GoogleDriveLinkResult, String> {
    let client_id = clean_google_client_id(&client_id)?;
    let client_secret = clean_google_client_secret(&client_secret)?;
    let listener = TcpListener::bind("127.0.0.1:0").map_err(err)?;
    let port = listener.local_addr().map_err(err)?.port();
    let redirect_uri = format!("http://127.0.0.1:{port}/");
    let state = oauth_random_urlsafe(32);
    let (verifier, challenge) = oauth_pkce_pair();
    let auth_url = format!(
        "{GOOGLE_AUTH_URL}?client_id={}&redirect_uri={}&response_type=code&scope={}&code_challenge={}&code_challenge_method=S256&state={}&access_type=offline&prompt=consent",
        urlencoding::encode(&client_id),
        urlencoding::encode(&redirect_uri),
        urlencoding::encode(GOOGLE_DRIVE_SCOPE),
        urlencoding::encode(&challenge),
        urlencoding::encode(&state),
    );

    tauri_plugin_opener::open_url(auth_url, None::<&str>)
        .map_err(|error| format!("Could not open Google sign-in in your browser: {error}"))?;

    let code =
        tauri::async_runtime::spawn_blocking(move || wait_for_oauth_callback(listener, state))
            .await
            .map_err(err)??;
    let client = reqwest::Client::new();
    let token = exchange_google_oauth_code(
        &client,
        &client_id,
        &client_secret,
        &code,
        &verifier,
        &redirect_uri,
    )
    .await?;
    let refresh_token = token.refresh_token.ok_or_else(|| {
        "Google did not return a refresh token. Unlink Google Drive and try linking again."
            .to_string()
    })?;
    let email = google_user_email(&client, &token.access_token)
        .await
        .unwrap_or(None);
    let folder = find_or_create_google_drive_folder(&client, &token.access_token).await?;
    let folder_name = folder
        .name
        .unwrap_or_else(|| GOOGLE_DRIVE_FOLDER_NAME.to_string());
    let stored = GoogleDriveStoredState {
        client_id,
        client_secret,
        refresh_token,
        email: email.clone(),
        folder_id: folder.id.clone(),
        folder_name: folder_name.clone(),
    };
    save_google_drive_state(&stored)?;

    Ok(GoogleDriveLinkResult {
        email,
        folder_id: folder.id,
        folder_name,
    })
}

#[tauri::command]
pub(crate) async fn google_drive_unlink() -> Result<(), String> {
    clear_google_drive_state()
}

/// Uploads a capture to its day folder. Images arrive as base64 PNG; recordings are read from their
/// file.
#[tauri::command]
pub(crate) async fn google_drive_upload_capture(
    app: AppHandle,
    payload: GoogleDriveUploadCapture,
) -> Result<GoogleDriveUploadResult, String> {
    let state = load_google_drive_state()?
        .ok_or_else(|| "Link Google Drive before uploading captures".to_string())?;
    let client = reqwest::Client::new();
    let access_token = google_drive_access_token(&client, &state).await?;
    let media_kind = normalized_media_kind(payload.media_kind.as_deref());
    let mime_type = payload
        .mime_type
        .as_deref()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| media_mime_type(media_kind));

    let filename = safe_local_media_filename(&payload.filename, media_kind);
    let day_folder_name =
        safe_drive_folder_name(payload.day_folder_name.as_deref(), &payload.captured_at);
    let day_folder = find_or_create_google_drive_child_folder(
        &client,
        &access_token,
        &state.folder_id,
        &day_folder_name,
    )
    .await?;
    let day_folder_id = day_folder.id.clone();
    let indexable_text = if media_kind == "image" {
        payload
            .ocr_text
            .as_deref()
            .and_then(truncate_indexable_text)
    } else {
        None
    };
    let ocr_indexed = indexable_text.is_some();
    let description = google_drive_description(&payload, indexable_text.as_deref());
    let mut metadata = json!({
        "name": filename.clone(),
        "mimeType": mime_type,
        "parents": [day_folder_id],
        "description": description,
        "appProperties": {
            "dendroCaptureId": clean_drive_app_property(&payload.capture_id, 120),
            "capturedAt": clean_drive_app_property(&payload.captured_at, 64),
            "driveDayFolder": clean_drive_app_property(&day_folder_name, 120),
            "mode": clean_drive_app_property(&payload.mode, 24),
            "mediaKind": clean_drive_app_property(media_kind, 24),
            "mimeType": clean_drive_app_property(mime_type, 64),
            "width": payload.width.to_string(),
            "height": payload.height.to_string(),
            "displayWidth": payload.display_width.to_string(),
            "displayHeight": payload.display_height.to_string(),
            "scaleFactor": clean_drive_app_property(payload.scale_factor, 24),
        }
    });
    if let Some(duration_ms) = payload.duration_ms {
        metadata["appProperties"]["durationMs"] = json!(duration_ms.to_string());
    }
    if let Some(frame_rate) = payload.frame_rate {
        metadata["appProperties"]["frameRate"] = json!(frame_rate.to_string());
    }
    if let Some(has_audio) = payload.has_audio {
        metadata["appProperties"]["hasAudio"] = json!(has_audio.to_string());
    }
    if let Some(text) = indexable_text.as_deref() {
        metadata["contentHints"] = json!({ "indexableText": text });
    }

    let metadata_part = multipart::Part::bytes(serde_json::to_vec(&metadata).map_err(err)?)
        .mime_str("application/json; charset=UTF-8")
        .map_err(err)?;
    let media_part = if media_kind == "video" {
        let source_path = payload
            .file_path
            .as_deref()
            .ok_or_else(|| "Video file path is missing".to_string())?;
        let path = validated_capture_source_path(&app, source_path)?;
        multipart::Part::file(path)
            .await
            .map_err(|error| format!("Could not read video for Google Drive upload: {error}"))?
            .file_name(filename)
            .mime_str(mime_type)
            .map_err(err)?
    } else {
        let png_base64 = payload
            .png_base64
            .as_deref()
            .ok_or_else(|| "PNG data is missing".to_string())?;
        let png = BASE64.decode(png_base64.as_bytes()).map_err(err)?;
        multipart::Part::bytes(png)
            .file_name(filename)
            .mime_str(mime_type)
            .map_err(err)?
    };
    let form = multipart::Form::new()
        .part("metadata", metadata_part)
        .part("media", media_part);
    let response = client
        .post(format!("{GOOGLE_DRIVE_UPLOAD_BASE}/files"))
        .bearer_auth(access_token)
        .query(&[
            ("uploadType", "multipart"),
            ("fields", "id,name,webViewLink"),
        ])
        .multipart(form)
        .send()
        .await
        .map_err(|error| format!("Could not upload capture to Google Drive: {error}"))?;
    let uploaded: GoogleDriveFile = google_json(response, "Google Drive capture upload").await?;
    Ok(GoogleDriveUploadResult {
        file_id: uploaded.id,
        web_view_link: uploaded.web_view_link,
        folder_view_link: Some(google_drive_folder_url(&day_folder.id)),
        ocr_indexed,
    })
}

/// Adds OCR text to the description and indexable text of an uploaded capture.
#[tauri::command]
pub(crate) async fn google_drive_update_capture_ocr(
    payload: GoogleDriveOcrUpdate,
) -> Result<GoogleDriveOcrUpdateResult, String> {
    let state = load_google_drive_state()?
        .ok_or_else(|| "Link Google Drive before updating OCR metadata".to_string())?;
    let file_id = clean_google_drive_file_id(&payload.file_id)?;
    let indexable_text = match truncate_indexable_text(&payload.ocr_text) {
        Some(text) => text,
        None => return Ok(GoogleDriveOcrUpdateResult { ocr_indexed: false }),
    };
    let client = reqwest::Client::new();
    let access_token = google_drive_access_token(&client, &state).await?;
    let description = google_drive_ocr_description(&payload, Some(&indexable_text));
    let metadata = json!({
        "description": description,
        "contentHints": {
            "indexableText": indexable_text,
        },
        "appProperties": {
            "dendroCaptureId": clean_drive_app_property(&payload.capture_id, 120),
            "capturedAt": clean_drive_app_property(&payload.captured_at, 64),
            "mode": clean_drive_app_property(&payload.mode, 24),
            "width": payload.width.to_string(),
            "height": payload.height.to_string(),
            "displayWidth": payload.display_width.to_string(),
            "displayHeight": payload.display_height.to_string(),
            "scaleFactor": clean_drive_app_property(payload.scale_factor, 24),
        }
    });
    let response = client
        .patch(format!(
            "{GOOGLE_DRIVE_API_BASE}/files/{}",
            urlencoding::encode(&file_id)
        ))
        .bearer_auth(access_token)
        .query(&[("fields", "id")])
        .json(&metadata)
        .send()
        .await
        .map_err(|error| format!("Could not update Google Drive OCR metadata: {error}"))?;
    let _: GoogleDriveFile = google_json(response, "Google Drive OCR metadata update").await?;
    Ok(GoogleDriveOcrUpdateResult { ocr_indexed: true })
}

use crate::error::AppError;
use crate::webapps::{self, CreateWebApp, WebApp};

#[tauri::command]
#[specta::specta]
pub async fn webapps_list() -> Result<Vec<WebApp>, AppError> {
    crate::blocking(webapps::list).await
}

#[tauri::command]
#[specta::specta]
pub async fn webapps_create(input: CreateWebApp) -> Result<WebApp, AppError> {
    webapps::create(input).await
}

#[tauri::command]
#[specta::specta]
pub async fn webapps_delete(id: String) -> Result<(), AppError> {
    crate::blocking(move || webapps::delete(&id)).await
}

#[tauri::command]
#[specta::specta]
pub async fn webapps_open(id: String) -> Result<(), AppError> {
    crate::blocking(move || webapps::open(&id)).await
}

#[tauri::command]
#[specta::specta]
pub async fn webapps_reveal(id: String) -> Result<(), AppError> {
    crate::blocking(move || webapps::reveal(&id)).await
}

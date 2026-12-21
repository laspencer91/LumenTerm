//! Only the copy marked by the NSIS bundler can invoke an installer.
//! Keep networking, signature checks and the installer URL out of the webview.
use crate::pty::Sessions;
use std::time::Duration;
use tauri::{utils::config::BundleType, AppHandle, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

const DOWNLOADS: &str = "https://github.com/laspencer91/LumenTerm/releases/download";

fn installed() -> bool {
    matches!(
        tauri::utils::platform::bundle_type(),
        Some(BundleType::Nsis)
    )
}

#[derive(serde::Serialize)]
pub struct UpdateStatus {
    version: String,
    installed: bool,
}

#[tauri::command]
pub fn update_status(app: AppHandle) -> UpdateStatus {
    UpdateStatus {
        version: app.package_info().version.to_string(),
        installed: installed(),
    }
}

fn expected_asset(version: &str, url: &str) -> bool {
    // Tauri already parses the version as semver and requires a newer version.
    !version.contains(['-', '+']) && url == format!("{DOWNLOADS}/v{version}/LumenTerm-Setup.exe")
}

async fn available(app: &AppHandle) -> Result<Option<Update>, String> {
    let handle = app.clone();
    let updater = app
        .updater_builder()
        .timeout(Duration::from_secs(15))
        .restart_after_install(true)
        .on_before_exit(move || {
            // Windows updater exits directly, bypassing RunEvent::Exit.
            handle.state::<Sessions>().close_all();
            handle.cleanup_before_exit();
        })
        .build()
        .map_err(|_| "Unable to initialize the updater.")?;
    let update = updater
        .check()
        .await
        .map_err(|_| "Could not check GitHub. Try again later.")?;
    if let Some(ref offer) = update {
        if !expected_asset(&offer.version, offer.download_url.as_str()) {
            return Err("Unexpected update source. Check the release page.".into());
        }
    }
    Ok(update)
}

#[tauri::command]
pub async fn check_update(app: AppHandle) -> Result<Option<String>, String> {
    Ok(available(&app).await?.map(|offer| offer.version))
}

// The Windows installer can close other running copies. Check again just
// before handing off, including when an extra window opened mid-download.
fn ensure_single_window() -> Result<(), String> {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, ERROR_NO_MORE_FILES, INVALID_HANDLE_VALUE},
        System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        },
    };
    let failure = "Unable to check for other Lumen windows. Try again.";
    // SAFETY: the snapshot is owned here, the entry has the required size,
    // and all successful handle acquisitions are paired with CloseHandle.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return Err(failure.into());
        }
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut ok = Process32FirstW(snapshot, &mut entry);
        let result = loop {
            if ok == 0 {
                break if std::io::Error::last_os_error().raw_os_error()
                    == Some(ERROR_NO_MORE_FILES as i32)
                {
                    Ok(())
                } else {
                    Err(failure.into())
                };
            }
            let name = entry
                .szExeFile
                .split(|c| *c == 0)
                .next()
                .unwrap_or_default();
            if entry.th32ProcessID != std::process::id()
                && String::from_utf16_lossy(name).eq_ignore_ascii_case("lumenterm.exe")
            {
                break Err("Close other Lumen windows before updating.".into());
            }
            ok = Process32NextW(snapshot, &mut entry);
        };
        CloseHandle(snapshot);
        result
    }
}

#[tauri::command]
pub async fn install_update(app: AppHandle, version: String) -> Result<(), String> {
    if !installed() {
        return Err("Portable copies update through GitHub Releases.".into());
    }
    ensure_single_window()?;
    // Re-fetch the manifest rather than trusting a cached URL or signature.
    let mut offer = available(&app)
        .await?
        .filter(|offer| offer.version == version)
        .ok_or("The release changed. Check for updates again.")?;
    offer.timeout = Some(Duration::from_secs(120));
    let bytes = offer
        .download(|_, _| {}, || {})
        .await
        .map_err(|_| "Could not download or verify the installer. Please retry.")?;
    ensure_single_window()?;
    offer
        .install(bytes)
        .map_err(|_| "Could not start the installer.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_signature() {
        let mut ctx = tauri::test::mock_context(tauri::test::noop_assets());
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(config["plugins"]["updater"]["requireSignedVersion"], true);
        ctx.config_mut().plugins = serde_json::from_value(config["plugins"].clone()).unwrap();
        ctx.package_info_mut().version = "0.0.0".parse().unwrap();
        let app = tauri::test::mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(ctx)
            .unwrap();
        let updater = app.updater().unwrap();
        // Release CI supplies the exact assets about to be published.
        let Some(folder) = std::env::var_os("LUMEN_RELEASE_DIR") else {
            return;
        };
        let folder = std::path::PathBuf::from(folder);
        let manifest = std::fs::read(folder.join("latest.json")).unwrap();
        let mut bytes = std::fs::read(folder.join("LumenTerm-Setup.exe")).unwrap();
        let mut offer = updater
            .restore_update(serde_json::from_slice(&manifest).unwrap())
            .unwrap()
            .expect("missing update");
        assert_eq!(offer.version, env!("CARGO_PKG_VERSION"));
        assert!(expected_asset(&offer.version, offer.download_url.as_str()));
        offer.verify(&bytes).expect("release signature");
        bytes[0] ^= 1;
        assert!(offer.verify(&bytes).is_err());
        bytes[0] ^= 1;
        offer.version = "99.0.0".into();
        assert!(offer.verify(&bytes).is_err());
    }

    #[test]
    fn only_the_matching_stable_windows_installer_is_accepted() {
        let valid = format!("{DOWNLOADS}/v1.2.3/LumenTerm-Setup.exe");
        assert!(expected_asset("1.2.3", &valid));
        assert!(!expected_asset("1.2.4", &valid));
        for wrong in [
            valid.replace("https:", "http:"),
            valid.replace("laspencer91", "other"),
            valid.replace("-Setup", ""),
            format!("{valid}?other"),
        ] {
            assert!(!expected_asset("1.2.3", &wrong));
        }
        assert!(!expected_asset(
            "1.2.3-beta",
            &valid.replace("1.2.3", "1.2.3-beta")
        ));
    }
}

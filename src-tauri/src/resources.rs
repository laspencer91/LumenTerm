//! Treat terminal text as untrusted data. Keep preview reads separate from
//! user-initiated Windows shell actions, including for OSC 8 hyperlinks.

use imagesize::ImageType;
use percent_encoding::percent_decode_str;
use std::{
    fs::{self, Metadata, OpenOptions},
    io::{Cursor, Read},
    os::windows::fs::{MetadataExt, OpenOptionsExt},
    path::{Component, Path, PathBuf},
};
use tauri::ipc::Response;
use url::Url;
use windows_sys::Win32::Storage::FileSystem::{
    GetDriveTypeW, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT,
};

const MAX_IMAGE_BYTES: u64 = 24 * 1024 * 1024;
const MAX_DOCUMENT_BYTES: u64 = 1024 * 1024;
const MAX_PIXELS: usize = 32 * 1024 * 1024;
const LOCAL_ONLY: &str = "Only local drive paths are supported";

fn unquote(s: &str) -> &str {
    let s = s.trim();
    for quote in ['"', '\'', '\u{60}', '<'] {
        let end = if quote == '<' { '>' } else { quote };
        if let Some(inner) = s.strip_prefix(quote).and_then(|v| v.strip_suffix(end)) {
            return inner;
        }
    }
    s
}

fn without_location(mut s: &str) -> &str {
    let digits = |v: &str| !v.is_empty() && v.bytes().all(|c| c.is_ascii_digit());
    // Relative Markdown links can carry a query or fragment. Ignore the
    // question mark in Windows' extended path prefix.
    let start = if s.starts_with(r"\\?\") { 4 } else { 0 };
    if let Some(offset) = s[start..].find(['?', '#']) {
        let (path, suffix) = s.split_at(start + offset);
        let ext = extension(Path::new(path));
        if suffix
            .strip_prefix("#L")
            .is_some_and(|line| line.starts_with(|c: char| c.is_ascii_digit()))
            || image_format(&ext).is_some()
            || matches!(ext.as_str(), "md" | "markdown" | "html" | "htm")
        {
            s = path;
        }
    }
    // MSVC foo.cpp(42,7) and the common foo.cpp:42:7 form.
    if let Some((path, location)) = s.strip_suffix(')').and_then(|s| s.rsplit_once('(')) {
        if path.contains('.') && location.split(',').all(digits) {
            s = path;
        }
    }
    for _ in 0..2 {
        if let Some((head, suffix)) = s.rsplit_once(':') {
            if digits(suffix) {
                s = head;
            }
        }
    }
    unquote(s)
}

fn drive_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && &bytes[1..3] == b":\\"
}

fn reserved(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    if matches!(
        stem.as_str(),
        "CON" | "AUX" | "PRN" | "NUL" | "CONIN$" | "CONOUT$"
    ) {
        return true;
    }
    matches!(
        stem.strip_prefix("COM")
            .or_else(|| stem.strip_prefix("LPT")),
        Some("0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
    )
}

fn local_path(input: &str) -> Result<String, String> {
    let mut s = input.replace('/', "\\");
    // Accept extended drive paths and absolute Markdown links like /D:/dir/file.
    if let Some(rest) = s.strip_prefix(r"\\?\").or_else(|| s.strip_prefix('\\')) {
        if drive_path(rest) {
            s = rest.to_owned();
        }
    }
    if let Some(rest) = s.strip_prefix(r"\mnt\") {
        let bytes = rest.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b'\\' {
            s = format!("{}:{}", rest[..1].to_ascii_uppercase(), &rest[1..]);
        }
    }
    if s.is_empty() || s.starts_with(r"\\") || s.chars().any(char::is_control) {
        return Err(LOCAL_ONLY.into());
    }
    let body = if drive_path(&s) { &s[3..] } else { &s };
    if body.contains([':', '*', '?', '"', '<', '>', '|'])
        || body.split('\\').any(|name| {
            !matches!(name, "." | "..") && (name.ends_with(['.', ' ']) || reserved(name))
        })
    {
        return Err("Invalid path or Windows device name".into());
    }
    Ok(s)
}

/// Pure path resolution. No I/O until the caller verifies the volume. Use the
/// directory associated with the original output line, never the app's cwd.
pub fn resolve_path(target: &str, cwd: &str) -> Result<PathBuf, String> {
    let target = unquote(target);
    let url = if target
        .get(..5)
        .is_some_and(|p| p.eq_ignore_ascii_case("file:"))
    {
        // Parsing can collapse surplus leading slashes in file:////host/share.
        // Reject UNC prefixes before normalization, then require a local drive.
        let normalized = target.replace('\\', "/");
        if normalized[5..].starts_with("////") {
            return Err(LOCAL_ONLY.into());
        }
        let url = Url::parse(&normalized).map_err(|_| "Invalid file URL")?;
        if url.host_str().is_some() {
            return Err(LOCAL_ONLY.into());
        }
        Some(url)
    } else {
        None
    };
    let path = url.as_ref().map_or(target, Url::path);
    let decoded = percent_decode_str(path)
        .decode_utf8()
        .map_err(|_| "Invalid path encoding")?;
    let mut path = local_path(without_location(&decoded))?;
    if url.is_some() && !drive_path(&path) {
        return Err(LOCAL_ONLY.into());
    }
    if path == "~" || path.starts_with(r"~\") {
        let home = std::env::var("USERPROFILE").map_err(|_| "No home directory")?;
        path = local_path(&format!("{home}{}", &path[1..]))?;
    }
    let full = if drive_path(&path) {
        PathBuf::from(path)
    } else {
        let base = local_path(cwd)?;
        if !drive_path(&base) {
            return Err(LOCAL_ONLY.into());
        }
        Path::new(&base).join(path)
    };
    let mut result = PathBuf::new();
    for part in full.components() {
        match part {
            Component::ParentDir => {
                result.pop();
            }
            Component::CurDir => {}
            _ => result.push(part),
        }
    }
    Ok(result)
}

// Reject mapped network drives and inspect ancestors in order, before
// traversing junctions, symlinks or files that would trigger a cloud download.
fn local_metadata(path: &Path) -> Result<Metadata, String> {
    let text = path.to_str().filter(|p| drive_path(p)).ok_or(LOCAL_ONLY)?;
    let root = [text.as_bytes()[0] as u16, b':' as u16, b'\\' as u16, 0];
    // SAFETY: root is a NUL-terminated drive root valid for the entire call.
    let drive = unsafe { GetDriveTypeW(root.as_ptr()) };
    if !matches!(drive, 2 | 3 | 5 | 6) {
        // removable, fixed, optical or RAM disk
        return Err(LOCAL_ONLY.into());
    }
    let mut part = PathBuf::from(&text[..3]);
    for name in path.components().skip(2) {
        part.push(name);
        let meta = fs::symlink_metadata(&part).map_err(|e| e.to_string())?;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err("Links, junctions and cloud placeholders are not supported".into());
        }
        if part == path {
            return Ok(meta);
        }
    }
    fs::metadata(path).map_err(|e| e.to_string())
}

pub(crate) fn local_directory(path: &Path) -> bool {
    path.to_str().is_some_and(|s| local_path(s).is_ok())
        && local_metadata(path).is_ok_and(|meta| meta.is_dir())
}

fn extension(path: &Path) -> String {
    path.extension()
        .and_then(|v| v.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

fn image_format(ext: &str) -> Option<ImageType> {
    match ext {
        "png" => Some(ImageType::Png),
        "jpg" | "jpeg" => Some(ImageType::Jpeg),
        "webp" => Some(ImageType::Webp),
        "gif" => Some(ImageType::Gif),
        "bmp" => Some(ImageType::Bmp),
        _ => None,
    }
}

fn check_image(bytes: &[u8], expected: ImageType) -> Result<(), String> {
    if imagesize::image_type(bytes).ok() != Some(expected) {
        return Err("Image does not match its file extension".into());
    }
    let size = expected
        .reader_size(&mut Cursor::new(bytes))
        .map_err(|e| e.to_string())?;
    if size.width == 0 || size.height == 0 || size.width.saturating_mul(size.height) > MAX_PIXELS {
        return Err("Image must be between 1 pixel and 32 megapixels".into());
    }
    Ok(())
}

fn read_preview(path: &Path) -> Result<Vec<u8>, String> {
    let ext = extension(path);
    let image = image_format(&ext);
    let limit = match ext.as_str() {
        "md" | "markdown" | "html" | "htm" => MAX_DOCUMENT_BYTES,
        _ if image.is_some() => MAX_IMAGE_BYTES,
        _ => return Err("No preview available for this file type".into()),
    };
    let meta = local_metadata(path)?;
    let too_large = format!("Preview exceeds {} MiB", limit / 1024 / 1024);
    if !meta.is_file() {
        return Err("Expected a file".into());
    }
    if meta.len() > limit {
        return Err(too_large);
    }
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|e| e.to_string())?;
    // A tool can continue writing after the metadata lookup.
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > limit {
        return Err(too_large);
    }
    if let Some(format) = image {
        check_image(&bytes, format)?;
    } else if bytes.contains(&0) || std::str::from_utf8(&bytes).is_err() {
        return Err("Expected a UTF-8 document".into());
    }
    Ok(bytes)
}

#[tauri::command]
pub async fn preview_file(target: String, cwd: String) -> Result<Response, String> {
    tauri::async_runtime::spawn_blocking(move || read_preview(&resolve_path(&target, &cwd)?))
        .await
        .map_err(|e| e.to_string())?
        .map(Response::new)
}

// Windows file associations can run scripts and shortcuts. Only launch known
// document types. Reveal everything else in Explorer so it can still be found.
fn use_default_app(path: &Path) -> bool {
    const EXTENSIONS: &[&str] = &[
        "md", "markdown", "html", "htm", "pdf", "txt", "log", "csv", "rtf", "json", "jsonc", "xml",
        "yaml", "yml", "toml", "ini", "cfg", "css", "c", "cc", "cpp", "cxx", "h", "hpp", "hxx",
        "cs", "rs", "go", "ts", "tsx", "jsx", "java", "swift", "hlsl", "glsl", "gd", "shader",
        "svg", "ico", "avif", "tga", "tif", "tiff", "psd", "blend", "glb", "gltf", "wav", "mp3",
        "ogg", "opus", "flac", "m4a", "mp4", "mkv", "webm", "mov", "docx", "xlsx", "pptx", "odt",
        "ods", "odp",
    ];
    let ext = extension(path);
    image_format(&ext).is_some() || EXTENSIONS.contains(&ext.as_str())
}

enum Action {
    Web(Url),
    Open(PathBuf),
    Reveal(PathBuf),
}

fn action(target: &str, cwd: &str) -> Result<Action, String> {
    let target = unquote(target);
    if let Ok(url) = Url::parse(target) {
        if matches!(url.scheme(), "http" | "https") && url.host().is_some() {
            if !url.username().is_empty()
                || url.password().is_some()
                || target.chars().any(char::is_control)
            {
                return Err("Invalid web link".into());
            }
            return Ok(Action::Web(url));
        }
    }
    let path = resolve_path(target, cwd)?;
    let meta = local_metadata(&path)?;
    if meta.is_dir() || (meta.is_file() && use_default_app(&path)) {
        Ok(Action::Open(path))
    } else {
        Ok(Action::Reveal(path))
    }
}

#[tauri::command]
pub async fn open_target(target: String, cwd: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        match action(&target, &cwd)? {
            Action::Web(url) => tauri_plugin_opener::open_url(url.as_str(), None::<&str>),
            Action::Open(path) => tauri_plugin_opener::open_path(path, None::<&str>),
            Action::Reveal(path) => tauri_plugin_opener::reveal_item_in_dir(path),
        }
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    const CWD: &str = r"D:\Development\Projects\My Game";

    #[test]
    fn resolves_historical_directory_and_source_locations() {
        let expected = Path::new(r"D:\Development\Projects\My Game\src\Àudio.cpp");
        for target in [
            r#""src\Àudio.cpp":13:11"#,
            r".\src\Àudio.cpp:13",
            r"build/../src/Àudio.cpp(13,11)",
            r"../My%20Game/src/%C3%80udio.cpp#L13-L16",
            r"/D:/Development/Projects/My Game/src/Àudio.cpp",
            r"file:///D:/Development/Projects/My%20Game/src/%C3%80udio.cpp#L13",
            r"file:///D:\Development\Projects\My%20Game\src\Àudio.cpp",
            r"\\?\D:\Development\Projects\My Game\src\Àudio.cpp",
            r"/mnt/d/Development/Projects/My Game/src/Àudio.cpp",
        ] {
            assert_eq!(resolve_path(target, CWD).unwrap(), expected, "{target}");
        }
    }

    #[test]
    fn rejects_unc_devices_streams_and_untrusted_schemes() {
        for target in [
            r"\\server\share\secret.png",
            r"//server/share/secret.png",
            r"file://server/share/a.png",
            r"file:////server/share/a.png",
            r"file://///server/share/a.png",
            r"file:///\server/share/a.png",
            r"file:///server/share/a.png",
            r"file:///%5Cserver/share/a.png",
            r"file:relative.png",
            r"\\?\UNC\host\path\img.png",
            r"\\.\pipe\test",
            r"\\?\GLOBALROOT\Device\HarddiskVolume1\img.png",
            r"%5C%5Cserver%5Cshare%5Ctest.png",
            r"D:\src\a.txt:content.md",
            r"C:ambiguous.png",
            r"relative\nUl.txt",
            r"AUX .jpg",
            r"LPT¹.md",
            r"javascript:alert(1)",
            r"shell:startup",
            r"truncated%00.exe",
        ] {
            assert!(resolve_path(target, CWD).is_err(), "{target}");
        }
        assert!(resolve_path("x.md", r"\\server\share").is_err());
    }

    #[test]
    fn handles_local_document_queries_and_anchors() {
        for suffix in ["?t=15", "#section", "?v=1#row"] {
            let path = resolve_path(&format!("docs/report.html{suffix}"), CWD).unwrap();
            assert_eq!(path, Path::new(CWD).join(r"docs\report.html"));
        }
    }

    #[test]
    fn opens_urls_with_their_query_and_fragment() {
        for target in [
            "https://example.org/?a=1&b=2#here",
            "http://localhost:5173/",
        ] {
            let Action::Web(url) = action(target, "").unwrap() else {
                panic!("Expected web URL")
            };
            assert_eq!(url.as_str(), target);
        }
        assert!(action("https://site.example@other.example", "").is_err());
    }

    #[test]
    fn separates_preview_and_shell_actions_without_launching_anything() {
        let cwd = env!("CARGO_MANIFEST_DIR");
        let Action::Open(doc) = action("../docs/example.md", cwd).unwrap() else {
            panic!()
        };
        assert_eq!(
            read_preview(&doc).unwrap(),
            include_bytes!("../../docs/example.md")
        );
        let Action::Open(source) = action("src/main.rs:1:2", cwd).unwrap() else {
            panic!()
        };
        assert!(read_preview(&source).is_err());
        assert!(matches!(action("src/", cwd), Ok(Action::Open(_))));
        let exe = std::env::current_exe().unwrap();
        assert!(matches!(
            action(exe.to_str().unwrap(), cwd),
            Ok(Action::Reveal(_))
        ));
        for ext in [
            "exe", "cmd", "ps1", "lnk", "vbs", "jar", "bat", "url", "hta", "scr", "js",
        ] {
            assert!(!use_default_app(
                &Path::new("report.png").with_extension(ext)
            ));
        }
    }

    #[test]
    fn checks_image_signature_and_decoded_size_before_returning_bytes() {
        let mut png = *b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01";
        assert!(check_image(&png, ImageType::Png).is_ok());
        assert!(check_image(&png, ImageType::Bmp).is_err());
        assert!(check_image(b"<html>test</html>", ImageType::Png).is_err());
        png[16..].fill(0xff);
        assert!(check_image(&png, ImageType::Png).is_err());
    }
}

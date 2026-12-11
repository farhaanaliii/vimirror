use std::env;
use std::fs;
use std::path::{Path, PathBuf};

fn main() {
    embed_icons();
    set_exe_icon();
}

fn embed_icons() {
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let icons_dir = manifest.join("assets").join("icons");
    println!("cargo:rerun-if-changed={}", icons_dir.display());
    let mut generated = String::from("pub static ICONS: &[(&str, &str)] = &[\n");

    for path in icon_paths(&icons_dir) {
        let name = path.file_name().unwrap().to_string_lossy();
        println!("cargo:rerun-if-changed={}", path.display());
        generated.push_str(&format!("    (\"icons/{name}\", include_str!(\"{}\")),\n", path.display().to_string().replace('\\', "/")));
    }

    generated.push_str("];\n");
    let out = PathBuf::from(env::var("OUT_DIR").unwrap()).join("icons.rs");
    fs::write(out, generated).unwrap();
}

fn icon_paths(icons_dir: &Path) -> Vec<PathBuf> {
    let read_dir = fs::read_dir(icons_dir).unwrap();
    let mut entries: Vec<_> = read_dir.map(|entry| entry.unwrap().path()).filter(|path| path.extension().is_some_and(|ext| ext == "svg")).collect();
    entries.sort();

    entries
}

#[cfg(windows)]
fn set_exe_icon() {
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let icon = manifest.join("../../assets/app-icon.ico");
    println!("cargo:rerun-if-changed={}", icon.display());

    if icon.exists() {
        winresource::WindowsResource::new().set_icon(icon.to_str().unwrap()).compile().unwrap();
    }
}

#[cfg(not(windows))]
fn set_exe_icon() {
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    println!("cargo:rerun-if-changed={}", manifest.join("../../assets/app-icon.ico").display());
}

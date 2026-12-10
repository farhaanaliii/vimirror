use std::env;
use std::path::PathBuf;

fn main() {
    set_exe_icon();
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

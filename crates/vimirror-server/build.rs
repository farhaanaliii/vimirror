use std::path::PathBuf;

fn main() {
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let icon_path = manifest_dir.join("../../assets/app-icon.ico");

    println!("cargo:rerun-if-changed={}", icon_path.display());

    #[cfg(windows)]
    embed_icon(&icon_path);
}

#[cfg(windows)]
fn embed_icon(icon_path: &std::path::Path) {
    if !icon_path.exists() {
        return;
    }

    let mut resource = winresource::WindowsResource::new();
    resource.set_icon(&icon_path.to_string_lossy());
    resource.compile().unwrap();
}

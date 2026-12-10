#!/bin/sh
set -eu

tag="${1:?usage: package-linux.sh <tag>}"
root="$(cd "$(dirname "$0")/.." && pwd)"
stage="$root/dist/vimirror-$tag-linux-x64"
deb_root="$root/dist/deb-root"

rm -rf "$stage" "$deb_root"
mkdir -p "$stage/data"
bin_dir="${VIMIRROR_BIN_DIR:-$root/target/release}"
cp "$bin_dir/vimirror-manager" "$stage/"
cp "$bin_dir/vimirror-server" "$stage/"
cp -r "$root/dist/web" "$stage/web"
cp "$root/dist/vimirror-extension.zip" "$stage/data/"
cp "$root/README.md" "$root/LICENSE" "$stage/"
tar -czf "$root/dist/vimirror-$tag-linux-x64.tar.gz" -C "$root/dist" "vimirror-$tag-linux-x64"

version="$(printf '%s' "$tag" | sed 's/^v//')"
mkdir -p "$deb_root/DEBIAN" "$deb_root/usr/lib/vimirror" "$deb_root/usr/bin" "$deb_root/usr/share/applications" "$deb_root/usr/share/icons/hicolor/128x128/apps"
cp -r "$stage/." "$deb_root/usr/lib/vimirror/"
ln -s ../lib/vimirror/vimirror-manager "$deb_root/usr/bin/vimirror-manager"
ln -s ../lib/vimirror/vimirror-server "$deb_root/usr/bin/vimirror-server"
cp "$root/assets/app-icon.png" "$deb_root/usr/share/icons/hicolor/128x128/apps/vimirror.png"
cat > "$deb_root/usr/share/applications/vimirror-manager.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=ViMirror Manager
Comment=Manage the ViMirror server and web viewer
Exec=/usr/lib/vimirror/vimirror-manager
Icon=vimirror
Terminal=false
Categories=Network;Utility;
EOF
cat > "$deb_root/DEBIAN/control" <<EOF
Package: vimirror
Version: $version
Section: net
Priority: optional
Architecture: amd64
Maintainer: Farhan Ali <i.farhanali.dev@gmail.com>
Depends: libfontconfig1, libvulkan1, libwayland-client0, libx11-xcb1, libxkbcommon0, libxkbcommon-x11-0
Description: Mirror a browser tab between profiles with approved remote control
 ViMirror Manager starts and watches the signaling server and web viewer.
 The host browser extension captures one tab after viewer approval.
EOF
chmod 755 "$deb_root" "$deb_root/DEBIAN"
dpkg-deb --build --root-owner-group "$deb_root" "$root/dist/vimirror-$tag-linux-x64.deb"

echo "packaged dist/vimirror-$tag-linux-x64.tar.gz and dist/vimirror-$tag-linux-x64.deb"

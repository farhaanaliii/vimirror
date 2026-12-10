import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const extension_source = join(root, "extension");
const core_crate = join(root, "crates", "vimirror-core");
const dist_extension = join(root, "dist", "extension");
const wasm_out = join(dist_extension, "wasm");

const vendor_files = ["bootstrap.min.css", "bootstrap.bundle.min.js", "bootstrap-LICENSE", "jquery.min.js", "jquery-LICENSE.txt", "lucide.min.js", "lucide-LICENSE"];

function fail(message) {
  throw new Error(message);
}

function assert_file(path, label) {
  if (!existsSync(path) || !statSync(path).isFile() || statSync(path).size === 0) {
    fail(`missing or empty ${label}: ${path}`);
  }
}

function assert_string(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    fail(`manifest field ${label} must be a non-empty string`);
  }
}

function referenced_files(manifest) {
  const files = [];

  if (manifest.icons !== undefined) {
    for (const [size, path] of Object.entries(manifest.icons)) {
      assert_string(path, `icons.${size}`);
      files.push(path);
    }
  }

  if (manifest.action !== undefined && manifest.action.default_popup !== undefined) {
    assert_string(manifest.action.default_popup, "action.default_popup");
    files.push(manifest.action.default_popup);
  }

  if (manifest.action !== undefined && manifest.action.default_icon !== undefined) {
    const icon = manifest.action.default_icon;
    const paths = typeof icon === "string" ? [icon] : Object.values(icon);
    for (const path of paths) {
      assert_string(path, "action.default_icon");
      files.push(path);
    }
  }

  if (manifest.background !== undefined && manifest.background.service_worker !== undefined) {
    assert_string(manifest.background.service_worker, "background.service_worker");
    files.push(manifest.background.service_worker);
  }

  if (manifest.options_page !== undefined) {
    assert_string(manifest.options_page, "options_page");
    files.push(manifest.options_page);
  }

  if (manifest.options_ui !== undefined && manifest.options_ui.page !== undefined) {
    assert_string(manifest.options_ui.page, "options_ui.page");
    files.push(manifest.options_ui.page);
  }

  if (manifest.content_scripts !== undefined) {
    if (!Array.isArray(manifest.content_scripts)) {
      fail("manifest field content_scripts must be an array");
    }

    for (const script of manifest.content_scripts) {
      const script_files = [...(script.js === undefined ? [] : script.js), ...(script.css === undefined ? [] : script.css)];
      for (const path of script_files) {
        assert_string(path, "content_scripts file");
        files.push(path);
      }
    }
  }

  if (manifest.web_accessible_resources !== undefined) {
    if (!Array.isArray(manifest.web_accessible_resources)) {
      fail("manifest field web_accessible_resources must be an array");
    }

    for (const entry of manifest.web_accessible_resources) {
      const resources = typeof entry === "string" ? [entry] : entry.resources;
      if (!Array.isArray(resources)) {
        fail("manifest web_accessible_resources entries must list resources");
      }

      for (const path of resources) {
        assert_string(path, "web_accessible_resources resource");
        if (!path.includes("*")) {
          files.push(path);
        }
      }
    }
  }

  return files;
}

function validate_manifest(base_dir, label, allow_generated_wasm) {
  const manifest_path = join(base_dir, "manifest.json");
  assert_file(manifest_path, `${label} manifest`);

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifest_path, "utf8"));
  } catch (error) {
    fail(`${label} manifest is not valid JSON: ${error.message}`);
  }

  if (manifest.manifest_version !== 3) {
    fail(`${label} manifest_version must be 3`);
  }

  assert_string(manifest.name, "name");
  assert_string(manifest.version, "version");

  for (const field of ["permissions", "host_permissions"]) {
    if (manifest[field] !== undefined && !Array.isArray(manifest[field])) {
      fail(`manifest field ${field} must be an array`);
    }
  }

  for (const path of referenced_files(manifest)) {
    if (allow_generated_wasm && path.startsWith("wasm/")) {
      continue;
    }

    assert_file(join(base_dir, path), `${label} file referenced by manifest (${path})`);
  }

  return manifest;
}

for (const name of vendor_files) {
  assert_file(join(extension_source, "vendor", name), `vendored file vendor/${name}`);
}

assert_file(join(core_crate, "Cargo.toml"), "core crate manifest");
const manifest = validate_manifest(extension_source, "source extension", true);

rmSync(dist_extension, { recursive: true, force: true });
mkdirSync(dist_extension, { recursive: true });
cpSync(extension_source, dist_extension, { recursive: true });

const wasm_pack = process.platform === "win32" ? "wasm-pack.cmd" : "wasm-pack";
const result = spawnSync(wasm_pack, ["build", core_crate, "--target", "web", "--release", "--out-dir", wasm_out, "--out-name", "vimirror_core"], { cwd: root, stdio: "inherit" });

if (result.error !== undefined) {
  fail(`could not run wasm-pack: ${result.error.message}`);
}

if (result.status !== 0) {
  fail(`wasm-pack build failed with exit code ${result.status}`);
}

for (const name of [".gitignore", "package.json", "README.md"]) {
  rmSync(join(wasm_out, name), { force: true });
}

assert_file(join(wasm_out, "vimirror_core.js"), "WASM core loader wasm/vimirror_core.js");
assert_file(join(wasm_out, "vimirror_core_bg.wasm"), "WASM core binary wasm/vimirror_core_bg.wasm");
validate_manifest(dist_extension, "built extension", false);

console.log(`built ${manifest.name} ${manifest.version} into dist/extension`);

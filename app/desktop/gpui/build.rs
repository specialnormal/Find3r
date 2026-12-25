//! Gives the Windows program its name, its picture and its version. The Mac app gets both from `deploy/gpui.sh`.
use std::{env, error::Error, fs, path::Path};

/// "true" while `cmd/windows.bun.ts` builds Find3r Edge.
const EDGE: &str = "FIND3R_EDGE_WINDOW";

/// The part of the resource file that people see under Properties. GPUI loads the icon by its number, which is 1, and
/// brings the manifest itself, so there is none here.
fn resource(name: &str, icon: &Path, version: &str) -> String {
    // Without what follows a dash, as in 1.2.3-next.4, and always four numbers.
    let number = version.split(['-', '+']).next().unwrap_or_default();
    let number = number.replace('.', ",");
    let icon = icon.display().to_string().replace('\\', "\\\\");
    let file = name.replace(' ', "-");
    format!(
        r#"1 ICON "{icon}"
1 VERSIONINFO
FILEVERSION {number},0
PRODUCTVERSION {number},0
FILEOS 0x40004
FILETYPE 0x1
BEGIN
  BLOCK "StringFileInfo"
  BEGIN
    BLOCK "040904B0"
    BEGIN
      VALUE "FileDescription", "{name}"
      VALUE "FileVersion", "{version}"
      VALUE "InternalName", "{name}"
      VALUE "LegalCopyright", "MIT License"
      VALUE "OriginalFilename", "{file}.exe"
      VALUE "ProductName", "{name}"
      VALUE "ProductVersion", "{version}"
    END
  END
  BLOCK "VarFileInfo"
  BEGIN
    VALUE "Translation", 0x409, 1200
  END
END
"#
    )
}

fn main() -> Result<(), Box<dyn Error>> {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-env-changed={EDGE}");
    if env::var_os("CARGO_CFG_WINDOWS").is_none() {
        return Ok(());
    }
    let own = env::var("CARGO_MANIFEST_DIR")?;
    let root = Path::new(&own).join("../../..");
    let (name, icon) = if env::var(EDGE).is_ok_and(|value| value == "true") {
        ("Find3r Edge", "deploy/edge-icon.ico")
    } else {
        ("Find3r", "deploy/icon.ico")
    };
    let (icon, package) = (root.join(icon), root.join("package.json"));
    for path in [&icon, &package] {
        println!("cargo:rerun-if-changed={}", path.display());
    }
    // The version of the whole project, which a release raises. This crate has none of its own.
    let package = fs::read_to_string(package)?;
    let version = package
        .split_once("\"version\": \"")
        .and_then(|(_, rest)| rest.split_once('"'))
        .map(|(version, _)| version)
        .ok_or("package.json has no version")?;
    let file = Path::new(&env::var("OUT_DIR")?).join("find3r.rc");
    fs::write(&file, resource(name, &icon, version))?;
    // Only Windows has the compiler for it. Elsewhere the program is checked and never linked.
    #[cfg(windows)]
    embed_resource::compile_for(&file, ["find3r-gpui"], embed_resource::NONE)
        .manifest_required()?;
    Ok(())
}

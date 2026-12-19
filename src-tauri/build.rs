fn main() {
    // Recompile the Windows executable resources whenever the ICO changes.
    println!("cargo:rerun-if-changed=icons/icon.ico");
    tauri_build::build()
}

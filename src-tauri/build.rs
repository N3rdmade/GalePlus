fn main() {
    println!(
        "cargo:rustc-env=BUILD_TIME={}",
        chrono::Utc::now().to_rfc3339()
    );

    let observer = "../observer-out/GalePlus.Observer.dll";
    println!("cargo:rerun-if-changed={observer}");
    let bytes = std::fs::read(observer).unwrap_or_default();
    let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    std::fs::write(out.join("observer.bin"), bytes).unwrap();
    tauri_build::build();
}

use std::fs;
use std::path::Path;

const FNV_OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;
const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;

fn fnv1a_update(mut hash: u64, bytes: &[u8]) -> u64 {
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    hash
}

fn hash_file(hash: u64, rel_path: &str, path: &Path) -> u64 {
    println!("cargo:rerun-if-changed={rel_path}");
    let contents = fs::read(path).unwrap_or_else(|err| panic!("failed to read {rel_path}: {err}"));
    let hash = fnv1a_update(hash, rel_path.as_bytes());
    let hash = fnv1a_update(hash, &[0]);
    let hash = fnv1a_update(hash, &contents);
    fnv1a_update(hash, &[0xff])
}

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=src");

    let mut hash = FNV_OFFSET_BASIS;
    hash = hash_file(hash, "Cargo.toml", Path::new("Cargo.toml"));

    let mut rs_files: Vec<String> = fs::read_dir("src")
        .expect("failed to read src directory")
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let path = entry.path();
            if path.is_file() && path.extension().and_then(|ext| ext.to_str()) == Some("rs") {
                entry.file_name().into_string().ok()
            } else {
                None
            }
        })
        .collect();
    rs_files.sort();

    for name in rs_files {
        let rel = format!("src/{name}");
        let path = Path::new("src").join(&name);
        hash = hash_file(hash, &rel, &path);
    }

    println!("cargo:rustc-env=OCU_SOURCE_HASH={hash:016x}");
}

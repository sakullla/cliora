use base64::{engine::general_purpose::STANDARD, Engine};
use chacha20poly1305::{
    aead::{Aead, KeyInit, Payload},
    XChaCha20Poly1305, XNonce,
};
use rand::RngExt;
use serde::{Deserialize, Serialize};

const MAX_CONTAINER: usize = 96 * 1024 * 1024;
pub const MAX_PLAINTEXT: usize = 64 * 1024 * 1024;
const MEMORY_KIB: u32 = 64 * 1024;
const ITERATIONS: u32 = 3;

// Protocol fixtures repeatedly unlock the same bundle or sync space. Cache only identical
// pure KDF inputs (passphrase, salt, params) in tests; the first derivation for each salt
// still runs the full production 64 MiB / 3-pass Argon2id cost, and `open_uncached` bypasses
// the cache completely for explicit uncached verification.
#[cfg(any(test, feature = "test-support"))]
type TestKdfKey = (String, [u8; 16], u32, u32, u32);

#[cfg(any(test, feature = "test-support"))]
fn test_kdf_cache() -> &'static std::sync::Mutex<std::collections::HashMap<TestKdfKey, [u8; 32]>> {
    static CACHE: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<TestKdfKey, [u8; 32]>>,
    > = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

#[cfg(any(test, feature = "test-support"))]
thread_local! {
    static TEST_BYPASS_KDF_CACHE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(any(test, feature = "test-support"))]
pub fn open_uncached(password: &str, purpose: &str, bytes: &[u8]) -> Result<Vec<u8>, String> {
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            TEST_BYPASS_KDF_CACHE.with(|flag| flag.set(false));
        }
    }
    TEST_BYPASS_KDF_CACHE.with(|flag| flag.set(true));
    let _reset = Reset;
    open(password, purpose, bytes)
}
const LANES: u32 = 4;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Header {
    magic: String,
    version: u32,
    purpose: String,
    epoch: u32,
    kdf: String,
    memory_kib: u32,
    iterations: u32,
    lanes: u32,
    salt: String,
    wrap_nonce: String,
    content_nonce: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Container {
    header: Header,
    wrapped_key: String,
    ciphertext: String,
}

/// Argon2's working memory as a mapping of its own. The macOS allocator keeps a freed 64 MiB block
/// resident for the life of the process, so one sync unlock would cost that much from then on.
/// Unmapping returns it at once, together with the password-derived contents.
#[cfg(target_os = "macos")]
struct KdfMemory {
    start: std::ptr::NonNull<argon2::Block>,
    blocks: usize,
}

#[cfg(target_os = "macos")]
impl KdfMemory {
    fn new(blocks: usize) -> Option<Self> {
        let bytes = blocks.checked_mul(argon2::Block::SIZE).filter(|bytes| *bytes > 0)?;
        // SAFETY: a new private anonymous mapping; no existing memory is touched.
        let start = unsafe {
            libc::mmap(std::ptr::null_mut(), bytes, libc::PROT_READ | libc::PROT_WRITE, libc::MAP_PRIVATE | libc::MAP_ANON, -1, 0)
        };
        if start == libc::MAP_FAILED {
            return None;
        }
        std::ptr::NonNull::new(start.cast()).map(|start| Self { start, blocks })
    }
}

#[cfg(target_os = "macos")]
impl AsMut<[argon2::Block]> for KdfMemory {
    fn as_mut(&mut self) -> &mut [argon2::Block] {
        // SAFETY: the mapping is page-aligned (`Block` needs 64 bytes), holds `blocks` blocks and is
        // owned by `self`. It starts zeroed, and every bit pattern is a valid `Block` of integers.
        unsafe { std::slice::from_raw_parts_mut(self.start.as_ptr(), self.blocks) }
    }
}

#[cfg(target_os = "macos")]
impl Drop for KdfMemory {
    fn drop(&mut self) {
        // SAFETY: exactly the range `new` mapped, and no borrow of it outlives `self`.
        unsafe { libc::munmap(self.start.as_ptr().cast(), self.blocks * argon2::Block::SIZE) };
    }
}

fn derive_key(argon: &argon2::Argon2, password: &str, salt: &[u8], key: &mut [u8]) -> Result<(), argon2::Error> {
    #[cfg(target_os = "macos")]
    {
        let memory = KdfMemory::new(argon.params().block_count()).ok_or(argon2::Error::OutOfMemory)?;
        argon.hash_password_into_with_memory(password.as_bytes(), salt, key, memory)
    }
    #[cfg(not(target_os = "macos"))]
    argon.hash_password_into(password.as_bytes(), salt, key)
}

fn random<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    rand::rng().fill(&mut bytes);
    bytes
}

fn decode<const N: usize>(value: &str) -> Result<[u8; N], String> {
    let bytes = STANDARD
        .decode(value)
        .map_err(|_| "加密包头损坏".to_string())?;
    bytes.try_into().map_err(|_| "加密包头长度无效".into())
}

fn wrapping_key(password: &str, header: &Header) -> Result<[u8; 32], String> {
    if password.is_empty() {
        return Err("请输入配置包口令".into());
    }
    if header.kdf != "argon2id"
        || !(8 * 1024..=MEMORY_KIB).contains(&header.memory_kib)
        || !(1..=ITERATIONS).contains(&header.iterations)
        || !(1..=LANES).contains(&header.lanes)
    {
        return Err("配置包密钥派生参数不受支持".into());
    }
    let salt = decode::<16>(&header.salt)?;
    #[cfg(any(test, feature = "test-support"))]
    let cache_key = (
        password.to_owned(),
        salt,
        header.memory_kib,
        header.iterations,
        header.lanes,
    );
    #[cfg(any(test, feature = "test-support"))]
    let bypass = TEST_BYPASS_KDF_CACHE.with(std::cell::Cell::get);
    #[cfg(any(test, feature = "test-support"))]
    if !bypass {
        if let Some(key) = test_kdf_cache()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(&cache_key)
            .copied()
        {
            return Ok(key);
        }
    }
    let params = argon2::Params::new(header.memory_kib, header.iterations, header.lanes, Some(32))
        .map_err(|_| "配置包密钥派生参数无效".to_string())?;
    let argon = argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params);
    let mut key = [0u8; 32];
    derive_key(&argon, password, &salt, &mut key)
        .map_err(|_| "无法解锁配置包".to_string())?;
    #[cfg(any(test, feature = "test-support"))]
    if !bypass {
        test_kdf_cache()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(cache_key, key);
    }
    Ok(key)
}

fn header_bytes(header: &Header) -> Result<Vec<u8>, String> {
    serde_json::to_vec(header).map_err(|_| "无法处理加密包头".into())
}

pub fn seal(password: &str, purpose: &str, plaintext: &[u8]) -> Result<Vec<u8>, String> {
    if password.len() < 12 {
        return Err("配置包口令至少需要 12 位".into());
    }
    if plaintext.len() > MAX_PLAINTEXT {
        return Err("可迁移资料超过 64 MiB".into());
    }
    if !matches!(purpose, "offline" | "webdav") {
        return Err("加密包用途无效".into());
    }
    let data_key = random::<32>();
    let header = Header {
        magic: "cliora-portable".into(),
        version: 1,
        purpose: purpose.into(),
        epoch: 1,
        kdf: "argon2id".into(),
        memory_kib: MEMORY_KIB,
        iterations: ITERATIONS,
        lanes: LANES,
        salt: STANDARD.encode(random::<16>()),
        wrap_nonce: STANDARD.encode(random::<24>()),
        content_nonce: STANDARD.encode(random::<24>()),
    };
    let aad = header_bytes(&header)?;
    let wrap_key = wrapping_key(password, &header)?;
    let wrapped_key = XChaCha20Poly1305::new((&wrap_key).into())
        .encrypt(
            &XNonce::from(decode::<24>(&header.wrap_nonce)?),
            Payload {
                msg: &data_key,
                aad: &aad,
            },
        )
        .map_err(|_| "无法加密资料密钥".to_string())?;
    let ciphertext = XChaCha20Poly1305::new((&data_key).into())
        .encrypt(
            &XNonce::from(decode::<24>(&header.content_nonce)?),
            Payload {
                msg: plaintext,
                aad: &aad,
            },
        )
        .map_err(|_| "无法加密配置包".to_string())?;
    let bytes = serde_json::to_vec(&Container {
        header,
        wrapped_key: STANDARD.encode(wrapped_key),
        ciphertext: STANDARD.encode(ciphertext),
    })
    .map_err(|_| "无法生成配置包".to_string())?;
    if bytes.len() > MAX_CONTAINER {
        return Err("配置包超过大小限制".into());
    }
    Ok(bytes)
}

pub fn open(password: &str, purpose: &str, bytes: &[u8]) -> Result<Vec<u8>, String> {
    if bytes.len() > MAX_CONTAINER {
        return Err("配置包超过大小限制".into());
    }
    let container: Container =
        serde_json::from_slice(bytes).map_err(|_| "配置包格式无法识别".to_string())?;
    let header = &container.header;
    if header.magic != "cliora-portable"
        || header.version != 1
        || header.epoch != 1
        || header.purpose != purpose
    {
        return Err("配置包版本或用途不受支持".into());
    }
    let aad = header_bytes(header)?;
    let wrap_key = wrapping_key(password, header)?;
    let wrapped = STANDARD
        .decode(&container.wrapped_key)
        .map_err(|_| "资料密钥损坏".to_string())?;
    if wrapped.len() != 48 {
        return Err("资料密钥长度无效".into());
    }
    let data_key = XChaCha20Poly1305::new((&wrap_key).into())
        .decrypt(
            &XNonce::from(decode::<24>(&header.wrap_nonce)?),
            Payload {
                msg: &wrapped,
                aad: &aad,
            },
        )
        .map_err(|_| "口令错误或配置包已损坏".to_string())?;
    let data_key: [u8; 32] = data_key
        .try_into()
        .map_err(|_| "资料密钥长度无效".to_string())?;
    let ciphertext = STANDARD
        .decode(&container.ciphertext)
        .map_err(|_| "配置包密文损坏".to_string())?;
    if ciphertext.len() > MAX_PLAINTEXT + 16 {
        return Err("配置包解密大小超过限制".into());
    }
    let plaintext = XChaCha20Poly1305::new((&data_key).into())
        .decrypt(
            &XNonce::from(decode::<24>(&header.content_nonce)?),
            Payload {
                msg: &ciphertext,
                aad: &aad,
            },
        )
        .map_err(|_| "口令错误或配置包已损坏".to_string())?;
    if plaintext.len() > MAX_PLAINTEXT {
        return Err("配置包内容超过大小限制".into());
    }
    Ok(plaintext)
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SyncEnvelope {
    magic: String,
    version: u32,
    space_id: String,
    nonce: String,
    wrap_nonce: String,
    wrapped_key: String,
    ciphertext: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SyncSpace {
    magic: String,
    version: u32,
    space_id: String,
    salt: String,
    nonce: String,
    wrapped_key: String,
    #[serde(default)]
    previous: Vec<WrappedSpaceKey>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WrappedSpaceKey {
    salt: String,
    nonce: String,
    wrapped_key: String,
}

fn sync_wrapping_key(password: &str, salt: &[u8; 16]) -> Result<[u8; 32], String> {
    if password.len() < 12 {
        return Err("同步加密口令至少需要 12 位".into());
    }
    #[cfg(any(test, feature = "test-support"))]
    let cache_key = (password.to_owned(), *salt, MEMORY_KIB, ITERATIONS, LANES);
    #[cfg(any(test, feature = "test-support"))]
    let bypass = TEST_BYPASS_KDF_CACHE.with(std::cell::Cell::get);
    #[cfg(any(test, feature = "test-support"))]
    if !bypass {
        if let Some(key) = test_kdf_cache()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(&cache_key)
            .copied()
        {
            return Ok(key);
        }
    }
    let params = argon2::Params::new(MEMORY_KIB, ITERATIONS, LANES, Some(32))
        .map_err(|_| "同步密钥参数无效".to_string())?;
    let mut key = [0u8; 32];
    let argon = argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params);
    derive_key(&argon, password, salt, &mut key)
        .map_err(|_| "同步密钥无法生成".to_string())?;
    #[cfg(any(test, feature = "test-support"))]
    if !bypass {
        test_kdf_cache()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(cache_key, key);
    }
    Ok(key)
}

pub fn make_sync_space(password: &str) -> Result<(String, [u8; 32], Vec<u8>), String> {
    let space_id = uuid::Uuid::new_v4().to_string();
    let key = random::<32>();
    let bytes = rewrap_sync_space(&space_id, &key, password)?;
    Ok((space_id, key, bytes))
}

pub fn rewrap_sync_space(
    space_id: &str,
    key: &[u8; 32],
    password: &str,
) -> Result<Vec<u8>, String> {
    let salt = random::<16>();
    let nonce = random::<24>();
    let wrap_key = sync_wrapping_key(password, &salt)?;
    let aad = format!("cliora-sync-space-v1:{space_id}");
    let wrapped = XChaCha20Poly1305::new((&wrap_key).into())
        .encrypt(
            &XNonce::from(nonce),
            Payload {
                msg: key,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "无法加密同步空间密钥".to_string())?;
    let bytes = serde_json::to_vec(&SyncSpace {
        magic: "cliora-sync-space".into(),
        version: 1,
        space_id: space_id.to_owned(),
        salt: STANDARD.encode(salt),
        nonce: STANDARD.encode(nonce),
        wrapped_key: STANDARD.encode(wrapped),
        previous: Vec::new(),
    })
    .map_err(|_| "无法生成同步空间".to_string())?;
    Ok(bytes)
}

pub fn stage_sync_space_rotation(
    space_id: &str,
    key: &[u8; 32],
    password: &str,
    old_bytes: &[u8],
) -> Result<Vec<u8>, String> {
    let old: SyncSpace = serde_json::from_slice(old_bytes).map_err(|_| "同步空间头损坏")?;
    if old.space_id != space_id {
        return Err("同步空间标识已变化".into());
    }
    let mut next: SyncSpace = serde_json::from_slice(&rewrap_sync_space(space_id, key, password)?)
        .map_err(|_| "无法生成同步空间头")?;
    next.previous.push(WrappedSpaceKey {
        salt: old.salt,
        nonce: old.nonce,
        wrapped_key: old.wrapped_key,
    });
    next.previous.extend(old.previous.into_iter().take(1));
    serde_json::to_vec(&next).map_err(|_| "无法生成轮换中的同步空间".into())
}

pub fn sync_space_has_previous(bytes: &[u8]) -> Result<bool, String> {
    let space: SyncSpace = serde_json::from_slice(bytes).map_err(|_| "同步空间头损坏")?;
    Ok(!space.previous.is_empty())
}

pub fn finish_sync_space_rotation(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let mut space: SyncSpace = serde_json::from_slice(bytes).map_err(|_| "同步空间头损坏")?;
    space.previous.clear();
    serde_json::to_vec(&space).map_err(|_| "无法结束同步空间口令轮换".into())
}

pub fn open_primary_sync_space(password: &str, bytes: &[u8]) -> Result<(String, [u8; 32]), String> {
    open_sync_space(password, &finish_sync_space_rotation(bytes)?)
}

pub fn open_sync_space(password: &str, bytes: &[u8]) -> Result<(String, [u8; 32]), String> {
    if bytes.len() > 8192 {
        return Err("同步空间头过大".into());
    }
    let space: SyncSpace =
        serde_json::from_slice(bytes).map_err(|_| "同步空间头损坏".to_string())?;
    if space.magic != "cliora-sync-space"
        || space.version != 1
        || uuid::Uuid::parse_str(&space.space_id).is_err()
    {
        return Err("同步空间版本不受支持".into());
    }
    let aad = format!("cliora-sync-space-v1:{}", space.space_id);
    let wraps = std::iter::once(WrappedSpaceKey {
        salt: space.salt,
        nonce: space.nonce,
        wrapped_key: space.wrapped_key,
    })
    .chain(space.previous);
    for wrapped in wraps.take(3) {
        let salt = decode::<16>(&wrapped.salt)?;
        let nonce = decode::<24>(&wrapped.nonce)?;
        let ciphertext = STANDARD
            .decode(&wrapped.wrapped_key)
            .map_err(|_| "同步空间密钥损坏")?;
        if ciphertext.len() != 48 {
            return Err("同步空间密钥长度无效".into());
        }
        let wrap_key = sync_wrapping_key(password, &salt)?;
        if let Ok(data_key) = XChaCha20Poly1305::new((&wrap_key).into()).decrypt(
            &XNonce::from(nonce),
            Payload {
                msg: &ciphertext,
                aad: aad.as_bytes(),
            },
        ) {
            return Ok((
                space.space_id,
                data_key.try_into().map_err(|_| "同步空间密钥长度无效")?,
            ));
        }
    }
    Err("同步加密口令错误或空间头损坏".into())
}

pub fn seal_sync(key: &[u8; 32], space_id: &str, plaintext: &[u8]) -> Result<Vec<u8>, String> {
    if plaintext.len() > MAX_PLAINTEXT {
        return Err("同步资料超过大小限制".into());
    }
    let nonce = random::<24>();
    let wrap_nonce = random::<24>();
    let object_key = random::<32>();
    let aad = format!("cliora-sync-v1:{space_id}");
    let wrapped_key = XChaCha20Poly1305::new(key.into())
        .encrypt(
            &XNonce::from(wrap_nonce),
            Payload {
                msg: &object_key,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "无法包装同步对象密钥".to_string())?;
    let ciphertext = XChaCha20Poly1305::new((&object_key).into())
        .encrypt(
            &XNonce::from(nonce),
            Payload {
                msg: plaintext,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "无法加密同步资料".to_string())?;
    serde_json::to_vec(&SyncEnvelope {
        magic: "cliora-sync".into(),
        version: 1,
        space_id: space_id.into(),
        nonce: STANDARD.encode(nonce),
        wrap_nonce: STANDARD.encode(wrap_nonce),
        wrapped_key: STANDARD.encode(wrapped_key),
        ciphertext: STANDARD.encode(ciphertext),
    })
    .map_err(|_| "无法生成同步资料".to_string())
}

pub fn open_sync(key: &[u8; 32], space_id: &str, bytes: &[u8]) -> Result<Vec<u8>, String> {
    if bytes.len() > MAX_CONTAINER {
        return Err("同步资料超过大小限制".into());
    }
    let envelope: SyncEnvelope = serde_json::from_slice(bytes).map_err(|error| {
        if bytes.is_empty() {
            "WebDAV 返回了空文件"
        } else if error.is_eof() {
            "同步资料不完整，文件在读取结束前已截断"
        } else {
            "文件不是有效的 Cliora 加密同步资料"
        }
    })?;
    if envelope.magic != "cliora-sync" || envelope.version != 1 || envelope.space_id != space_id {
        return Err("同步空间或版本不匹配".into());
    }
    let nonce = decode::<24>(&envelope.nonce)?;
    let wrap_nonce = decode::<24>(&envelope.wrap_nonce)?;
    let wrapped = STANDARD
        .decode(&envelope.wrapped_key)
        .map_err(|_| "同步对象密钥损坏".to_string())?;
    if wrapped.len() != 48 {
        return Err("同步对象密钥长度无效".into());
    }
    let ciphertext = STANDARD
        .decode(&envelope.ciphertext)
        .map_err(|_| "同步密文损坏".to_string())?;
    if ciphertext.len() > MAX_PLAINTEXT + 16 {
        return Err("同步密文超过大小限制".into());
    }
    let aad = format!("cliora-sync-v1:{space_id}");
    let object_key = XChaCha20Poly1305::new(key.into())
        .decrypt(
            &XNonce::from(wrap_nonce),
            Payload {
                msg: &wrapped,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "同步对象密钥认证失败".to_string())?;
    let object_key: [u8; 32] = object_key
        .try_into()
        .map_err(|_| "同步对象密钥长度无效".to_string())?;
    XChaCha20Poly1305::new((&object_key).into())
        .decrypt(
            &XNonce::from(nonce),
            Payload {
                msg: &ciphertext,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "同步口令错误或远端资料已损坏".to_string())
}

#[cfg(all(test, target_os = "macos"))]
mod kdf_memory_tests {
    /// Memory the kernel charges to this process, as Activity Monitor shows it.
    fn footprint() -> u64 {
        let mut usage = std::mem::MaybeUninit::<libc::rusage_info_v2>::zeroed();
        // SAFETY: the buffer has the size RUSAGE_INFO_V2 writes, for this process.
        let status = unsafe { libc::proc_pid_rusage(std::process::id() as i32, libc::RUSAGE_INFO_V2, usage.as_mut_ptr().cast()) };
        assert_eq!(status, 0);
        // SAFETY: filled by the successful call above; all-zero is valid as well.
        unsafe { usage.assume_init() }.ri_phys_footprint
    }

    #[test]
    fn own_memory_derives_the_same_key() {
        let params = argon2::Params::new(8 * 1024, 1, 4, Some(32)).unwrap();
        let argon = argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params);
        let (mut own, mut allocated) = ([0u8; 32], [0u8; 32]);
        super::derive_key(&argon, "synthetic password", &[7; 16], &mut own).unwrap();
        argon.hash_password_into(b"synthetic password", &[7; 16], &mut allocated).unwrap();
        assert_eq!(own, allocated);
    }

    /// Runs alone in a process of its own: other tests allocate at the same time.
    #[test]
    fn unlocking_returns_its_working_memory() {
        const CHILD: &str = "CLIORA_KDF_FOOTPRINT_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "portable::crypto::kdf_memory_tests::unlocking_returns_its_working_memory", "--test-threads=1"])
                .env(CHILD, "1")
                .status()
                .unwrap();
            assert!(status.success());
            return;
        }
        let params = argon2::Params::new(super::MEMORY_KIB, 1, super::LANES, Some(32)).unwrap();
        let argon = argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params);
        let before = footprint();
        super::derive_key(&argon, "synthetic password", &[7; 16], &mut [0u8; 32]).unwrap();
        let kept = footprint().saturating_sub(before);
        assert!(kept < 16 * 1024 * 1024, "{kept} bytes stayed resident after the key was derived");
    }
}

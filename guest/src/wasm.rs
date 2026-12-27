//! ABI v1. The host creates one instance per call and drops it afterwards, so
//! nothing here is ever freed.

use crate::protocol::{self, Device, DeviceError, DeviceInfo};

/// `contract/ABI.md` promises that device data fits.
const DEVICE_BUFFER: usize = 8 * 1024;

#[link(wasm_import_module = "luna_v1")]
extern "C" {
    fn device_info(out_ptr: *mut u8, capacity: i32) -> i32;
}

struct Host;

impl Device for Host {
    fn info(&self) -> Result<DeviceInfo, DeviceError> {
        let mut buffer = vec![0u8; DEVICE_BUFFER];
        // SAFETY: the host writes at most `capacity` bytes to this buffer.
        let written = unsafe { device_info(buffer.as_mut_ptr(), DEVICE_BUFFER as i32) };
        match usize::try_from(written) {
            Ok(len) => buffer
                .get(..len)
                .and_then(|raw| serde_json::from_slice(raw).ok())
                .ok_or(DeviceError::Unavailable),
            Err(_) if written == -1 => Err(DeviceError::Denied),
            Err(_) => Err(DeviceError::Unavailable),
        }
    }
}

fn give(bytes: Vec<u8>) -> i64 {
    let bytes = bytes.leak();
    (((bytes.as_ptr() as usize as u64) << 32) | bytes.len() as u64) as i64
}

#[no_mangle]
extern "C" fn alloc(len: i32) -> i32 {
    let mut buffer = Vec::<u8>::new();
    match usize::try_from(len) {
        Ok(len) if len > 0 && buffer.try_reserve_exact(len).is_ok() => {
            buffer.leak().as_mut_ptr() as usize as i32
        }
        _ => 0,
    }
}

#[no_mangle]
extern "C" fn manifest() -> i64 {
    give(protocol::manifest())
}

#[no_mangle]
extern "C" fn handle(ptr: i32, len: i32) -> i64 {
    // SAFETY: ABI v1 passes the address from `alloc(len)` with `len` bytes set.
    let input =
        unsafe { core::slice::from_raw_parts(ptr as u32 as *const u8, len as u32 as usize) };
    give(protocol::handle(input, &Host))
}

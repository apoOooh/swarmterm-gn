//! The paired renderer resolves a pane-scoped opaque handle to a gallery path.
//! Never register here. The desktop gallery must already have done so.
use super::{final_path, is_drive_path, is_network_path, mime, open_registered, FileService};
use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Seek, SeekFrom},
    path::Path,
    time::UNIX_EPOCH,
};

mod signature;

const CHUNK_BYTES: u64 = 192 * 1024;
/// One large chunk can occupy a slow phone connection for many seconds.
const SMALL_CHUNK_BYTES: u64 = 64 * 1024;
const IMAGE_LIMIT: u64 = 16 * 1024 * 1024;
const VIDEO_LIMIT: u64 = 64 * 1024 * 1024;

#[derive(serde::Serialize)]
pub(crate) struct Chunk {
    mime: &'static str,
    size: u64,
    version: String,
    data: String,
}

#[cfg(windows)]
fn local_options(path: &str) -> Option<fs::OpenOptions> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::{
        Storage::FileSystem::{GetDriveTypeW, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ},
        System::WindowsProgramming::{DRIVE_CDROM, DRIVE_FIXED, DRIVE_RAMDISK, DRIVE_REMOVABLE},
    };
    // is_drive_path already checked the ASCII drive prefix. A drive letter
    // can still point at an SMB share, and a second colon names a stream.
    let root = [path.as_bytes()[0] as u16, b':' as u16, b'\\' as u16, 0];
    // SAFETY: root is a NUL-terminated drive root, valid for this call.
    let drive = unsafe { GetDriveTypeW(root.as_ptr()) };
    if path[2..].contains(':')
        || !matches!(
            drive,
            DRIVE_FIXED | DRIVE_REMOVABLE | DRIVE_CDROM | DRIVE_RAMDISK
        )
    {
        return None;
    }
    // Do not follow a replacement link or allow writers/renames to overlap
    // the read. No handles survive the request, even on cancellation.
    let mut options = fs::File::options();
    options
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .share_mode(FILE_SHARE_READ);
    Some(options)
}

/// File ID catches atomic replacements even with a preserved write time.
/// ChangeTime also covers an in-place write followed by restoring the mtime.
#[cfg(windows)]
fn hash_identity(file: &fs::File, hash: &mut Sha256) -> Option<()> {
    use std::{mem::MaybeUninit, os::windows::io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        FileBasicInfo, FileIdInfo, GetFileInformationByHandleEx, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_BASIC_INFO, FILE_ID_INFO,
    };
    let mut basic = MaybeUninit::<FILE_BASIC_INFO>::uninit();
    let mut id = MaybeUninit::<FILE_ID_INFO>::uninit();
    // SAFETY: the live file owns the handle. Each output matches the
    // requested information class and is only observed on success.
    let (basic, id) = unsafe {
        if GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileBasicInfo,
            basic.as_mut_ptr().cast(),
            size_of::<FILE_BASIC_INFO>() as u32,
        ) == 0
            || GetFileInformationByHandleEx(
                file.as_raw_handle(),
                FileIdInfo,
                id.as_mut_ptr().cast(),
                size_of::<FILE_ID_INFO>() as u32,
            ) == 0
        {
            return None;
        }
        (basic.assume_init(), id.assume_init())
    };
    if basic.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return None;
    }
    hash.update(id.VolumeSerialNumber.to_le_bytes());
    hash.update(id.FileId.Identifier);
    hash.update(basic.ChangeTime.to_le_bytes());
    Some(())
}

#[derive(PartialEq)]
struct Stamp {
    size: u64,
    gallery: String,
    version: String,
}

fn stamp(file: &fs::File) -> Option<Stamp> {
    let meta = file.metadata().ok()?;
    let size = meta.len();
    let modified = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    let gallery = format!("{}:{size}", modified.as_millis());
    // Keep platform file IDs local. Only the first request can use the
    // gallery's coarser stamp. Later reads must match the full precision.
    let mut hash = Sha256::new();
    hash.update(modified.as_nanos().to_le_bytes());
    #[cfg(windows)]
    hash_identity(file, &mut hash)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        hash.update(meta.dev().to_le_bytes());
        hash.update(meta.ino().to_le_bytes());
        hash.update(meta.ctime().to_le_bytes());
        hash.update(meta.ctime_nsec().to_le_bytes());
    }
    let version = format!("{gallery}:{:x}", hash.finalize());
    Some(Stamp {
        size,
        gallery,
        version,
    })
}

/// All failures are opaque, including OS errors, missing files and stale
/// versions. A request can only choose between two read lengths.
pub(crate) fn read_chunk(
    service: &FileService,
    path: &str,
    offset: u64,
    version: Option<&str>,
    length: Option<u64>,
) -> Option<Chunk> {
    let length = length.unwrap_or(CHUNK_BYTES);
    if !matches!(length, CHUNK_BYTES | SMALL_CHUNK_BYTES) {
        return None;
    }
    let (mime, stamp, bytes) = read(service, path, offset, version, length)?;
    Some(Chunk {
        mime,
        size: stamp.size,
        version: stamp.version,
        data: STANDARD.encode(bytes),
    })
}

/// The whole image, only for the desktop's own renderer. It makes the small
/// preview there, so the phone need not download the original for a tile.
pub(crate) fn read_image(service: &FileService, path: &str, version: &str) -> Option<Vec<u8>> {
    let (mime, _, bytes) = read(service, path, 0, Some(version), IMAGE_LIMIT)?;
    mime.starts_with("image/").then_some(bytes)
}

fn read(
    service: &FileService,
    path: &str,
    offset: u64,
    version: Option<&str>,
    length: u64,
) -> Option<(&'static str, Stamp, Vec<u8>)> {
    let requested = Path::new(path);
    if (offset > 0 && version.is_none())
        || !is_drive_path(path)
        || is_network_path(path)
        || !service.gallery_registered(requested)
    {
        return None;
    }
    #[cfg(windows)]
    let options = local_options(path)?;
    #[cfg(not(windows))]
    let options = fs::File::options();
    // Pin ancestors before opening the leaf. The exact registered path is
    // required even when a junction now targets a second registered item.
    let _parents = crate::remote_catalog::guard(requested.parent()?)?;
    let (mut file, real) = open_registered(service, path, options).ok()?;
    if real != requested {
        return None;
    }
    let mime = mime(&real)?;
    let limit = if mime.starts_with("video/") {
        VIDEO_LIMIT
    } else {
        IMAGE_LIMIT
    };
    let before = stamp(&file)?;
    if before.size > limit
        || offset >= before.size
        || version.is_some_and(|v| v != before.version && (offset != 0 || v != before.gallery))
    {
        return None;
    }

    // Verify the container on every open, including seeks. Reuse the header
    // as the start of chunk zero so those are exactly the bytes we return.
    let mut header = [0; 512];
    let header_len = header.len().min(before.size as usize);
    let header = &mut header[..header_len];
    file.read_exact(header).ok()?;
    if !signature::matches(mime, header, before.size) {
        return None;
    }
    let count = (before.size - offset).min(length) as usize;
    let mut bytes = vec![0; count];
    if offset == 0 {
        bytes[..header.len()].copy_from_slice(header);
        file.read_exact(&mut bytes[header.len()..]).ok()?;
    } else {
        file.seek(SeekFrom::Start(offset)).ok()?;
        file.read_exact(&mut bytes).ok()?;
    }
    if stamp(&file)? != before
        || final_path(&file, requested).ok()? != real
        || !service.gallery_registered(&real)
    {
        return None;
    }
    Some((mime, before, bytes))
}

#[cfg(test)]
mod tests;

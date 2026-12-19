//! Bounded signature checks only. The phone decodes the raster or video
//! from a local blob using the validated MIME type.

pub(super) fn matches(mime: &str, header: &[u8], size: u64) -> bool {
    const PNG_IHDR: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR";
    match mime {
        "image/png" => header.len() >= 33 && header.starts_with(PNG_IHDR),
        "image/jpeg" => {
            let [0xff, 0xd8, 0xff, marker, hi, lo, ..] = header else {
                return false;
            };
            let len = u64::from(u16::from_be_bytes([*hi, *lo]));
            matches!(*marker, 0xc0..=0xcf | 0xdb | 0xdd | 0xe0..=0xef | 0xfe)
                && len >= 2
                && len + 4 <= size
        }
        "image/gif" => header.len() >= 13 && matches!(&header[..6], b"GIF87a" | b"GIF89a"),
        "image/webp" => {
            header.len() >= 20
                && header.starts_with(b"RIFF")
                && &header[8..12] == b"WEBP"
                && matches!(&header[12..16], b"VP8 " | b"VP8L" | b"VP8X")
                && u64::from(u32::from_le_bytes(header[4..8].try_into().unwrap())) + 8 == size
        }
        "video/mp4" | "video/quicktime" => iso_video(header, size, mime),
        "video/webm" => webm(header).unwrap_or(false),
        _ => false,
    }
}

fn iso_video(header: &[u8], size: u64, mime: &str) -> bool {
    if header.len() < 16 || &header[4..8] != b"ftyp" {
        return false;
    }
    let len = u64::from(u32::from_be_bytes(header[..4].try_into().unwrap()));
    if !(16..=size).contains(&len) || !len.is_multiple_of(4) {
        return false;
    }
    // AVIF and HEIF also have an ftyp box, sometimes with a compatible ISO
    // brand. Restrict the major brand and keep QuickTime separate.
    let major = &header[8..12];
    if mime == "video/quicktime" {
        return major == b"qt  ";
    }
    const MP4_BRANDS: &[&[u8]] = &[
        b"isom", b"iso2", b"iso3", b"iso4", b"iso5", b"iso6", b"mp41", b"mp42", b"avc1", b"M4V ",
        b"dash",
    ];
    MP4_BRANDS.contains(&major)
}

/// Read a variable-width EBML number. The first set bit indicates its
/// length. A zero prefix, overflow or truncated input fails closed.
fn vint(input: &mut &[u8]) -> Option<usize> {
    let first = *input.first()?;
    let width = first.leading_zeros() as usize + 1;
    if width > 8 {
        return None;
    }
    let (encoded, rest) = input.split_at_checked(width)?;
    *input = rest;
    let mut value = u64::from(first) & (0xff >> width);
    for &byte in &encoded[1..] {
        value = (value << 8) | u64::from(byte);
    }
    value.try_into().ok()
}

/// Matroska has the same EBML magic. Require the exact WebM DocType in the
/// declared header, never a marker found by scanning arbitrary payload.
fn webm(header: &[u8]) -> Option<bool> {
    let mut input = header.strip_prefix(b"\x1a\x45\xdf\xa3")?;
    let len = vint(&mut input)?;
    let mut fields = input.get(..len)?;
    let mut found = false;
    while !fields.is_empty() {
        let doc_type = fields.starts_with(b"\x42\x82");
        vint(&mut fields)?;
        let len = vint(&mut fields)?;
        let (value, rest) = fields.split_at_checked(len)?;
        if doc_type {
            if found || value != b"webm" {
                return Some(false);
            }
            found = true;
        }
        fields = rest;
    }
    Some(found)
}

use super::{read_image, Chunk, FileService, SMALL_CHUNK_BYTES};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::fs;
use tempfile::TempDir;

const PNG: &[u8] = include_bytes!("../../../../icons/32x32.png");
const MP4: &[u8] = b"\0\0\0\x18ftypisom\0\0\x02\0isommp42";
const MOV: &[u8] = b"\0\0\0\x14ftypqt  \0\0\x02\0qt  ";
const WEBM: &[u8] = b"\x1a\x45\xdf\xa3\x8b\x42\x86\x81\x01\x42\x82\x84webm";

fn read_chunk(
    service: &FileService,
    path: &str,
    offset: u64,
    version: Option<&str>,
) -> Option<Chunk> {
    super::read_chunk(service, path, offset, version, None)
}

fn registered(name: &str, data: &[u8]) -> (TempDir, FileService, String) {
    let dir = tempfile::tempdir().unwrap();
    let service = FileService::new(dir.path().join("history"));
    let path = dir.path().join(name);
    fs::write(&path, data).unwrap();
    let path = service.register_user_media(path.to_str().unwrap()).unwrap();
    (dir, service, path.to_str().unwrap().to_owned())
}

#[test]
fn reads_only_the_registered_canonical_file() {
    let (dir, service, path) = registered("shot.png", PNG);
    let other = dir.path().join("other.png");
    fs::write(&other, PNG).unwrap();
    for denied in [
        other.to_str().unwrap(),
        "shot.png",
        r"\\server\share\shot.png",
        "//server/share/shot.png",
        r"\\?\UNC\server\share\shot.png",
        r"\\.\pipe\shot.png",
        r"C:\a.txt:shot.png",
    ] {
        assert!(read_chunk(&service, denied, 0, None).is_none());
    }
    let detected = service.check_detected_media(&["other.png".into()], dir.path());
    assert!(detected[0].is_some());
    assert!(read_chunk(&service, other.to_str().unwrap(), 0, None).is_none());
    assert!(read_chunk(&service, &path, 0, None).is_some());
    service.unregister_media(&[path.clone().into()]);
    assert!(read_chunk(&service, &path, 0, None).is_none());
}

#[test]
fn private_stores_from_other_instances_stay_local_on_first_gallery_open() {
    for (store, pid) in [
        ("swarmterm-clipboard", "314"),
        ("SWARMTERM-Clipboard", "159"),
        ("swarmterm-marked", "265"),
        ("SwarmTerm-MARKED", "358"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join(store).join(pid);
        fs::create_dir_all(&folder).unwrap();
        let file = folder.join("shot.png");
        fs::write(&file, PNG).unwrap();
        // A new instance has no in-memory record of the previous writer.
        let service = FileService::new(dir.path().join("history"));
        let path = service.register_user_media(file.to_str().unwrap()).unwrap();
        let raw = path.to_str().unwrap();
        assert!(read_chunk(&service, raw, 0, None).is_none(), "{store}");
        let local = super::super::read_registered_image(&service, raw).unwrap();
        assert_eq!(local, PNG);
        // Even a later registration by the owning store cannot promote it.
        let (_, added) = service.register_media_tracked(raw, &folder).unwrap();
        assert!(!added);
        assert!(!service.gallery_registered(&path));
    }

    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("swarmterm-marked-screens");
    fs::create_dir(&folder).unwrap();
    let file = folder.join("shot.png");
    fs::write(&file, PNG).unwrap();
    let service = FileService::new(dir.path().join("history"));
    let path = service.register_user_media(file.to_str().unwrap()).unwrap();
    assert!(read_chunk(&service, path.to_str().unwrap(), 0, None).is_some());
}

#[test]
fn clipboard_and_marked_grants_stay_local_across_duplicate_opens() {
    let dir = tempfile::tempdir().unwrap();
    let service = FileService::new(dir.path().join("history"));
    let file = dir.path().join("clip.png");
    fs::write(&file, PNG).unwrap();
    let (path, added) = service
        .register_media_tracked("clip.png", dir.path())
        .unwrap();
    assert!(added);
    let raw = path.to_str().unwrap();
    assert!(read_chunk(&service, raw, 0, None).is_none());
    // Detection can issue media_open for a path already in the store.
    assert_eq!(service.register_user_media(raw).unwrap(), path);
    assert!(read_chunk(&service, raw, 0, None).is_none());
    let local = super::super::read_registered_image(&service, raw).unwrap();
    assert_eq!(local, PNG);
    service.unregister_media(std::slice::from_ref(&path));
    assert!(!service.unrooted_registered(&path));
}

#[cfg(windows)]
#[test]
fn canonical_store_path_is_private_even_through_a_junction() {
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("swarmterm-marked").join("987");
    fs::create_dir_all(&folder).unwrap();
    fs::write(folder.join("image.png"), PNG).unwrap();
    let alias = dir.path().join("other");
    junction::create(&folder, &alias).unwrap();
    let service = FileService::new(dir.path().join("history"));
    let path = service
        .register_user_media(alias.join("image.png").to_str().unwrap())
        .unwrap();
    junction::delete(&alias).unwrap();
    assert!(!service.gallery_registered(&path));
    assert!(read_chunk(&service, path.to_str().unwrap(), 0, None).is_none());
}

#[cfg(windows)]
#[test]
fn denies_concurrent_writers_and_redirects_even_to_another_gallery_item() {
    let (other_dir, service, other) = registered("shot.png", PNG);
    let dir = tempfile::tempdir().unwrap();
    let subdir = dir.path().join("pane");
    fs::create_dir(&subdir).unwrap();
    let file = subdir.join("shot.png");
    fs::write(&file, PNG).unwrap();
    let path = service.register_user_media(file.to_str().unwrap()).unwrap();
    let raw = path.to_str().unwrap();
    let writer = fs::File::options().write(true).open(raw).unwrap();
    assert!(read_chunk(&service, raw, 0, None).is_none());
    drop(writer);
    assert!(read_chunk(&service, raw, 0, None).is_some());
    fs::remove_file(file).unwrap();
    fs::remove_dir(&subdir).unwrap();
    junction::create(other_dir.path(), &subdir).unwrap();
    assert!(read_chunk(&service, &other, 0, None).is_some());
    assert!(read_chunk(&service, raw, 0, None).is_none());
    junction::delete(&subdir).unwrap();
}

#[test]
fn signatures_match_the_gallery_raster_and_video_extensions() {
    let jpg = b"\xff\xd8\xff\xe0\0\x10JFIF\0\x01\x01\0\0\x01\0\x01\0\0";
    let gif = b"GIF89a\x01\0\x01\0\0\0\0";
    let webp = b"RIFF\x10\0\0\0WEBPVP8L\x04\0\0\0\x2f\0\0\0";
    for (name, bytes, mime) in [
        ("screen.PNG", PNG, "image/png"),
        ("photo.jpg", jpg, "image/jpeg"),
        ("photo.jpeg", jpg, "image/jpeg"),
        ("animation.gif", gif, "image/gif"),
        ("screenshot.webp", webp, "image/webp"),
        ("clip.mp4", MP4, "video/mp4"),
        ("clip.m4v", MP4, "video/mp4"),
        ("movie.mov", MOV, "video/quicktime"),
        ("recording.webm", WEBM, "video/webm"),
    ] {
        let (_dir, service, path) = registered(name, bytes);
        let chunk = read_chunk(&service, &path, 0, None).unwrap();
        assert_eq!(chunk.mime, mime, "{name}");
        assert_eq!(chunk.size, bytes.len() as u64);
        assert_eq!(STANDARD.decode(chunk.data).unwrap(), bytes);
    }
}

#[test]
fn refuses_spoofs_truncation_and_other_container_types() {
    for (name, data) in [
        ("page.png", b"<html>not an image</html>".as_slice()),
        ("vector.jpg", b"<svg onload='trap()'/>"),
        ("empty.png", b""),
        ("bad.png", b"\x89PNG\r\n\x1a\n"),
        ("bad.jpg", b"\xff\xd8\xff"),
        ("bad.gif", b"GIF89a"),
        ("bad.webp", b"RIFF\x10\0\0\0WAVEfmt \x04\0\0\0fake"),
        ("wrong.gif", PNG),
        ("wrong.mp4", MOV),
        ("wrong.mov", MP4),
        ("renamed.mp4", b"\0\0\0\x10ftypavif\0\0\0\0"),
        ("truncated.mp4", b"\0\0\0\xffftypisom\0\0\0\0"),
        ("other.webm", b"\x1a\x45\xdf\xa3\x8b\x42\x82\x88matroska"),
        ("tail.webm", b"\x1a\x45\xdf\xa3\x80\x42\x82\x84webm"),
        ("bad.webm", b"\x1a\x45\xdf\xa3\0\x42\x82\x84webm"),
    ] {
        let (_dir, service, path) = registered(name, data);
        assert!(read_chunk(&service, &path, 0, None).is_none(), "{name}");
    }
}

#[test]
fn caps_chunks_and_pins_all_continuations_to_the_first_read() {
    let mut bytes = MP4.to_vec();
    bytes.resize(192 * 1024, 17);
    bytes.extend([42, 43]);
    let (dir, service, path) = registered("clip.mp4", &bytes);
    let detected = service.check_detected_media(std::slice::from_ref(&path), dir.path());
    let hit = detected[0].as_ref().unwrap();
    let coarse = format!("{}:{}", hit.mtime_ms, hit.size);
    let first = read_chunk(&service, &path, 0, Some(&coarse)).unwrap();
    assert_eq!(first.size, hit.size);
    assert!(first.version.starts_with(&format!("{coarse}:")));
    assert_eq!(STANDARD.decode(first.data).unwrap(), bytes[..192 * 1024]);
    let offset = 192 * 1024;
    for expected in [None, Some(coarse.as_str()), Some(""), Some("stale")] {
        assert!(read_chunk(&service, &path, offset, expected).is_none());
    }
    let pin = Some(first.version.as_str());
    let last = read_chunk(&service, &path, offset, pin).unwrap();
    assert_eq!(last.version, first.version);
    assert_eq!(last.size, first.size);
    assert_eq!(STANDARD.decode(last.data).unwrap(), [42, 43]);
    assert!(read_chunk(&service, &path, first.size, pin).is_none());
    assert!(read_chunk(&service, &path, u64::MAX, pin).is_none());
    assert!(read_chunk(&service, &path, 0, Some("stale")).is_none());
    service.unregister_media(std::slice::from_ref(&hit.path));
    assert!(read_chunk(&service, &path, offset, pin).is_none());
}

#[test]
fn rejects_overwrites_including_replacements_with_the_same_size_and_mtime() {
    let (dir, service, path) = registered("clip.mp4", MP4);
    let first = read_chunk(&service, &path, 0, None).unwrap();
    let modified = fs::metadata(&path).unwrap().modified().unwrap();
    let replacement = dir.path().join("new.mp4");
    fs::write(&replacement, MP4).unwrap();
    fs::File::options()
        .write(true)
        .open(&replacement)
        .unwrap()
        .set_modified(modified)
        .unwrap();
    fs::rename(&replacement, &path).unwrap();
    assert!(read_chunk(&service, &path, 1, Some(&first.version)).is_none());
    let fresh = read_chunk(&service, &path, 0, None).unwrap();
    assert_ne!(fresh.version, first.version);
    fs::write(&path, [MP4, b"extra"].concat()).unwrap();
    assert!(read_chunk(&service, &path, 1, Some(&fresh.version)).is_none());
    fs::write(&path, b"<svg/>").unwrap();
    assert!(read_chunk(&service, &path, 0, None).is_none());
}

#[test]
fn enforces_inclusive_image_and_video_size_caps_before_reading() {
    for (name, bytes, limit) in [
        ("image.png", PNG, 16 * 1024 * 1024),
        ("video.mp4", MP4, 64 * 1024 * 1024),
    ] {
        let (_dir, service, path) = registered(name, bytes);
        let resize = |len| {
            fs::File::options()
                .write(true)
                .open(&path)
                .unwrap()
                .set_len(len)
                .unwrap()
        };
        resize(limit);
        let first = read_chunk(&service, &path, 0, None).unwrap();
        assert_eq!(first.size, limit);
        assert_eq!(first.data.len(), 256 * 1024);
        resize(limit + 1);
        assert!(read_chunk(&service, &path, 0, None).is_none());
    }
}

#[test]
fn small_chunks_and_the_whole_image_pass_the_same_checks() {
    let mut data = PNG.to_vec();
    data.resize(SMALL_CHUNK_BYTES as usize + 5, 7);
    let (_dir, service, path) = registered("shot.png", &data);
    let small = |offset, version: Option<&str>| {
        super::read_chunk(&service, &path, offset, version, Some(SMALL_CHUNK_BYTES))
    };
    let first = small(0, None).unwrap();
    let rest = small(SMALL_CHUNK_BYTES, Some(&first.version)).unwrap();
    let mut joined = STANDARD.decode(first.data).unwrap();
    assert_eq!(joined.len() as u64, SMALL_CHUNK_BYTES);
    joined.extend(STANDARD.decode(rest.data).unwrap());
    assert_eq!(joined, data);
    for length in [0, 1, SMALL_CHUNK_BYTES + 1, u64::MAX] {
        assert!(super::read_chunk(&service, &path, 0, None, Some(length)).is_none());
    }

    let gallery = first.version.rsplit_once(':').unwrap().0;
    assert_eq!(read_image(&service, &path, gallery).unwrap(), data);
    assert!(read_image(&service, &path, "1:2").is_none());
    service.unregister_media(&[path.clone().into()]);
    assert!(read_image(&service, &path, gallery).is_none());

    let (_dir, service, path) = registered("clip.mp4", MP4);
    let version = read_chunk(&service, &path, 0, None).unwrap().version;
    assert!(read_image(&service, &path, &version).is_none());
}

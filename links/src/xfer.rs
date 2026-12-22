// File-tree stream shared by both sides of the clipboard file transfer.
// Entry: [kind u8: 0 file, 1 dir, 255 end][name_len u16][name UTF-8, '/'-separated][size u64 (files)][data]
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};

pub const MAX_TOTAL: u64 = 20 << 30; // refuse absurd copies (20 GB)

fn put_name(w: &mut impl Write, kind: u8, name: &str) -> io::Result<()> {
    w.write_all(&[kind])?;
    w.write_all(&(name.len() as u16).to_le_bytes())?;
    w.write_all(name.as_bytes())
}

fn walk(w: &mut impl Write, path: &Path, rel: &str, total: &mut u64) -> io::Result<()> {
    let md = std::fs::metadata(path)?;
    if md.is_dir() {
        put_name(w, 1, rel)?;
        let mut kids: Vec<_> = std::fs::read_dir(path)?.flatten().collect();
        kids.sort_by_key(|e| e.file_name());
        for k in kids {
            let n = k.file_name().to_string_lossy().into_owned();
            walk(w, &k.path(), &format!("{rel}/{n}"), total)?;
        }
    } else if md.is_file() {
        *total += md.len();
        if *total > MAX_TOTAL { return Err(io::Error::other("copy too large")); }
        put_name(w, 0, rel)?;
        w.write_all(&md.len().to_le_bytes())?;
        let mut f = std::fs::File::open(path)?;
        let n = io::copy(&mut (&mut f).take(md.len()), w)?;
        if n != md.len() { return Err(io::Error::other("file changed while copying")); }
    }
    Ok(())
}

pub fn write_entries(w: impl Write, roots: &[PathBuf]) -> io::Result<()> {
    let mut w = BufWriter::with_capacity(1 << 20, w);
    let mut total = 0u64;
    for r in roots {
        let n = r.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "item".into());
        walk(&mut w, r, &n, &mut total)?;
    }
    put_name(&mut w, 255, "")?;
    w.flush()
}

fn clean(part: &str) -> String {
    let s: String = part.chars().map(|c| if "<>:\"|?*\\".contains(c) || (c as u32) < 32 { '_' } else { c }).collect();
    let s = s.trim_end_matches(['.', ' ']).to_string();
    if s.is_empty() || s == ".." || s == "." { "_".into() } else { s }
}

/// Reads entries into `dest`; returns the top-level items created.
pub fn read_entries(r: impl Read, dest: &Path) -> io::Result<Vec<PathBuf>> {
    let mut r = BufReader::with_capacity(1 << 20, r);
    let mut tops = Vec::new();
    let mut total = 0u64;
    loop {
        let mut h = [0u8; 3];
        r.read_exact(&mut h)?;
        let len = u16::from_le_bytes([h[1], h[2]]) as usize;
        let mut name = vec![0u8; len];
        r.read_exact(&mut name)?;
        if h[0] == 255 { return Ok(tops); }
        let name = String::from_utf8_lossy(&name).into_owned();
        let parts: Vec<String> = name.split('/').map(clean).collect();
        let mut p = dest.to_path_buf();
        for c in &parts { p.push(c); }
        if parts.len() == 1 { tops.push(p.clone()); }
        match h[0] {
            1 => std::fs::create_dir_all(&p)?,
            0 => {
                let mut sz = [0u8; 8];
                r.read_exact(&mut sz)?;
                let sz = u64::from_le_bytes(sz);
                total += sz;
                if total > MAX_TOTAL { return Err(io::Error::other("copy too large")); }
                if let Some(d) = p.parent() { std::fs::create_dir_all(d)?; }
                let mut f = BufWriter::with_capacity(1 << 20, std::fs::File::create(&p)?);
                let n = io::copy(&mut (&mut r).take(sz), &mut f)?;
                f.flush()?;
                if n != sz { return Err(io::Error::other("short file")); }
            }
            _ => return Err(io::Error::other("bad entry")),
        }
    }
}

/// Keeps only the newest `keep` transfer folders under `base`, then makes a new one.
pub fn new_stage(base: &Path, keep: usize) -> io::Result<PathBuf> {
    std::fs::create_dir_all(base)?;
    let mut old: Vec<_> = std::fs::read_dir(base)?.flatten().filter(|e| e.path().is_dir()).map(|e| e.path()).collect();
    old.sort();
    while old.len() >= keep { let _ = std::fs::remove_dir_all(old.remove(0)); }
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let d = base.join(format!("{t}"));
    std::fs::create_dir_all(&d)?;
    Ok(d)
}

#[cfg(target_os = "linux")]
pub fn auth(s: &mut std::net::TcpStream, token: &[u8]) -> io::Result<()> {
    if token.is_empty() || token.len() > 255 { return Err(io::Error::other("invalid token length")); }
    let mut hello = vec![token.len() as u8];
    hello.extend_from_slice(token);
    s.write_all(&hello)?;
    let mut ack = [0u8; 1];
    s.read_exact(&mut ack)?;
    if ack[0] != b'K' { return Err(io::Error::other("auth refused")); }
    Ok(())
}

//! Zero-dependency ISO/IEC 18004 QR Code (Byte mode, ECC Level L) SVG generator for pairing tickets (R1, ADR-2).
//!
//! Supports QR versions 1..=40 (up to 2,953 UTF-8 bytes), which comfortably covers compact
//! `cliora-pair://v1/<base64url>` URIs (~450–900 bytes). Renders crisp minimal `<svg>` paths
//! with a 4-module quiet zone suitable for desktop Settings display and mobile camera scanning.

/// Total codewords, EC codewords per block, and block counts `(g1_blocks, g1_data, g2_blocks, g2_data)`
/// for Error Correction Level L across ISO/IEC 18004 Versions 1..=40.
struct VersionSpec {
    total_codewords: usize,
    ec_per_block: usize,
    g1_blocks: usize,
    g1_data: usize,
    g2_blocks: usize,
    g2_data: usize,
}

impl VersionSpec {
    const fn data_capacity(&self) -> usize {
        self.g1_blocks * self.g1_data + self.g2_blocks * self.g2_data
    }
}

const VERSION_L_SPECS: [VersionSpec; 40] = [
    VersionSpec { total_codewords: 26, ec_per_block: 7, g1_blocks: 1, g1_data: 19, g2_blocks: 0, g2_data: 0 },      // V1
    VersionSpec { total_codewords: 44, ec_per_block: 10, g1_blocks: 1, g1_data: 34, g2_blocks: 0, g2_data: 0 },     // V2
    VersionSpec { total_codewords: 70, ec_per_block: 15, g1_blocks: 1, g1_data: 55, g2_blocks: 0, g2_data: 0 },     // V3
    VersionSpec { total_codewords: 100, ec_per_block: 20, g1_blocks: 1, g1_data: 80, g2_blocks: 0, g2_data: 0 },    // V4
    VersionSpec { total_codewords: 134, ec_per_block: 26, g1_blocks: 1, g1_data: 108, g2_blocks: 0, g2_data: 0 },   // V5
    VersionSpec { total_codewords: 172, ec_per_block: 18, g1_blocks: 2, g1_data: 68, g2_blocks: 0, g2_data: 0 },    // V6
    VersionSpec { total_codewords: 196, ec_per_block: 20, g1_blocks: 2, g1_data: 78, g2_blocks: 0, g2_data: 0 },    // V7
    VersionSpec { total_codewords: 242, ec_per_block: 24, g1_blocks: 2, g1_data: 97, g2_blocks: 0, g2_data: 0 },    // V8
    VersionSpec { total_codewords: 292, ec_per_block: 30, g1_blocks: 2, g1_data: 116, g2_blocks: 0, g2_data: 0 },   // V9
    VersionSpec { total_codewords: 346, ec_per_block: 18, g1_blocks: 2, g1_data: 68, g2_blocks: 2, g2_data: 69 },   // V10
    VersionSpec { total_codewords: 404, ec_per_block: 20, g1_blocks: 4, g1_data: 81, g2_blocks: 0, g2_data: 0 },    // V11
    VersionSpec { total_codewords: 466, ec_per_block: 24, g1_blocks: 2, g1_data: 92, g2_blocks: 2, g2_data: 93 },   // V12
    VersionSpec { total_codewords: 532, ec_per_block: 26, g1_blocks: 4, g1_data: 107, g2_blocks: 0, g2_data: 0 },   // V13
    VersionSpec { total_codewords: 581, ec_per_block: 30, g1_blocks: 3, g1_data: 115, g2_blocks: 1, g2_data: 116 }, // V14
    VersionSpec { total_codewords: 655, ec_per_block: 22, g1_blocks: 5, g1_data: 87, g2_blocks: 1, g2_data: 88 },   // V15
    VersionSpec { total_codewords: 733, ec_per_block: 24, g1_blocks: 5, g1_data: 98, g2_blocks: 1, g2_data: 99 },   // V16
    VersionSpec { total_codewords: 815, ec_per_block: 28, g1_blocks: 1, g1_data: 107, g2_blocks: 5, g2_data: 108 }, // V17
    VersionSpec { total_codewords: 901, ec_per_block: 30, g1_blocks: 5, g1_data: 120, g2_blocks: 1, g2_data: 121 }, // V18
    VersionSpec { total_codewords: 991, ec_per_block: 28, g1_blocks: 3, g1_data: 113, g2_blocks: 4, g2_data: 114 }, // V19
    VersionSpec { total_codewords: 1085, ec_per_block: 28, g1_blocks: 3, g1_data: 107, g2_blocks: 5, g2_data: 108 },// V20
    VersionSpec { total_codewords: 1156, ec_per_block: 28, g1_blocks: 4, g1_data: 116, g2_blocks: 4, g2_data: 117 },// V21
    VersionSpec { total_codewords: 1258, ec_per_block: 28, g1_blocks: 2, g1_data: 111, g2_blocks: 7, g2_data: 112 },// V22
    VersionSpec { total_codewords: 1364, ec_per_block: 30, g1_blocks: 4, g1_data: 121, g2_blocks: 5, g2_data: 122 },// V23
    VersionSpec { total_codewords: 1474, ec_per_block: 30, g1_blocks: 6, g1_data: 117, g2_blocks: 4, g2_data: 118 },// V24
    VersionSpec { total_codewords: 1588, ec_per_block: 26, g1_blocks: 8, g1_data: 106, g2_blocks: 4, g2_data: 107 },// V25
    VersionSpec { total_codewords: 1706, ec_per_block: 28, g1_blocks: 10, g1_data: 114, g2_blocks: 2, g2_data: 115 },// V26
    VersionSpec { total_codewords: 1828, ec_per_block: 30, g1_blocks: 8, g1_data: 122, g2_blocks: 4, g2_data: 123 },// V27
    VersionSpec { total_codewords: 1921, ec_per_block: 30, g1_blocks: 3, g1_data: 117, g2_blocks: 10, g2_data: 118 },// V28
    VersionSpec { total_codewords: 2051, ec_per_block: 30, g1_blocks: 7, g1_data: 116, g2_blocks: 7, g2_data: 117 },// V29
    VersionSpec { total_codewords: 2185, ec_per_block: 30, g1_blocks: 5, g1_data: 115, g2_blocks: 10, g2_data: 116 },// V30
    VersionSpec { total_codewords: 2323, ec_per_block: 30, g1_blocks: 13, g1_data: 115, g2_blocks: 3, g2_data: 116 },// V31
    VersionSpec { total_codewords: 2465, ec_per_block: 30, g1_blocks: 17, g1_data: 115, g2_blocks: 0, g2_data: 0 },  // V32
    VersionSpec { total_codewords: 2611, ec_per_block: 30, g1_blocks: 17, g1_data: 115, g2_blocks: 1, g2_data: 116 },// V33
    VersionSpec { total_codewords: 2761, ec_per_block: 30, g1_blocks: 13, g1_data: 115, g2_blocks: 6, g2_data: 116 },// V34
    VersionSpec { total_codewords: 2876, ec_per_block: 30, g1_blocks: 12, g1_data: 121, g2_blocks: 7, g2_data: 122 },// V35
    VersionSpec { total_codewords: 3034, ec_per_block: 30, g1_blocks: 6, g1_data: 121, g2_blocks: 14, g2_data: 122 },// V36
    VersionSpec { total_codewords: 3196, ec_per_block: 30, g1_blocks: 17, g1_data: 122, g2_blocks: 4, g2_data: 123 },// V37
    VersionSpec { total_codewords: 3362, ec_per_block: 30, g1_blocks: 4, g1_data: 122, g2_blocks: 18, g2_data: 123 },// V38
    VersionSpec { total_codewords: 3532, ec_per_block: 30, g1_blocks: 20, g1_data: 117, g2_blocks: 4, g2_data: 118 },// V39
    VersionSpec { total_codewords: 3706, ec_per_block: 30, g1_blocks: 19, g1_data: 118, g2_blocks: 6, g2_data: 119 },// V40
];

/// Encode `payload` bytes into a QR matrix (`size x size` booleans where `true` = dark module).
pub fn encode_qr_matrix(payload: &[u8]) -> Result<(usize, Vec<bool>), String> {
    let version = select_version(payload.len())?;
    let spec = &VERSION_L_SPECS[version - 1];
    let data_codewords = build_data_codewords(payload, version, spec.data_capacity());
    let final_codewords = interleave_with_ec(&data_codewords, spec);
    let size = version * 4 + 17;

    let mut base_modules = vec![false; size * size];
    let mut is_function = vec![false; size * size];
    draw_function_patterns(version, size, &mut base_modules, &mut is_function);
    draw_codewords(size, &final_codewords, &mut base_modules, &is_function);

    // Evaluate masks 0..=7 and pick the lowest ISO/IEC 18004 penalty score.
    let mut best_mask = 0u8;
    let mut best_penalty = u32::MAX;
    let mut best_modules = base_modules.clone();
    for mask in 0u8..8 {
        let mut candidate = base_modules.clone();
        apply_mask(size, mask, &mut candidate, &is_function);
        draw_format_bits(size, mask, &mut candidate);
        let penalty = compute_penalty(size, &candidate);
        if penalty < best_penalty {
            best_penalty = penalty;
            best_mask = mask;
            best_modules = candidate;
        }
    }
    let _ = best_mask;
    Ok((size, best_modules))
}

/// Render `text` as a standalone QR Code SVG string with a 4-module white quiet zone.
pub fn render_qr_svg(text: &str) -> Result<String, String> {
    let (size, modules) = encode_qr_matrix(text.as_bytes())?;
    let quiet = 4usize;
    let total = size + quiet * 2;
    let mut path = String::with_capacity(modules.len() * 4);
    for y in 0..size {
        let mut x = 0;
        while x < size {
            if !modules[y * size + x] {
                x += 1;
                continue;
            }
            let run_start = x;
            while x < size && modules[y * size + x] {
                x += 1;
            }
            let run_len = x - run_start;
            use std::fmt::Write;
            let _ = write!(
                path,
                "M{},{}h{}v1h-{}z",
                run_start + quiet,
                y + quiet,
                run_len,
                run_len
            );
        }
    }
    Ok(format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {total} {total}" shape-rendering="crispEdges" role="img" aria-label="Cliora Pairing QR Code"><rect width="100%" height="100%" fill="#ffffff"/><path d="{path}" fill="#111111"/></svg>"##
    ))
}

fn select_version(byte_len: usize) -> Result<usize, String> {
    for (idx, spec) in VERSION_L_SPECS.iter().enumerate() {
        let version = idx + 1;
        let count_bits = if version <= 9 { 8 } else { 16 };
        let needed_bits = 4 + count_bits + byte_len * 8;
        if needed_bits <= spec.data_capacity() * 8 {
            return Ok(version);
        }
    }
    Err("配对内容超过 QR 码最大容量".into())
}

fn push_bits(bits: &mut Vec<u8>, value: u32, count: usize) {
    for i in (0..count).rev() {
        bits.push(((value >> i) & 1) as u8);
    }
}

fn build_data_codewords(payload: &[u8], version: usize, capacity: usize) -> Vec<u8> {
    let mut bits = Vec::with_capacity(capacity * 8);
    // Byte mode indicator = 0100
    push_bits(&mut bits, 0b0100, 4);
    let count_bits = if version <= 9 { 8 } else { 16 };
    push_bits(&mut bits, payload.len() as u32, count_bits);
    for &byte in payload {
        push_bits(&mut bits, u32::from(byte), 8);
    }
    let cap_bits = capacity * 8;
    let terminator = (cap_bits.saturating_sub(bits.len())).min(4);
    push_bits(&mut bits, 0, terminator);
    while bits.len() % 8 != 0 {
        bits.push(0);
    }
    let mut codewords = Vec::with_capacity(capacity);
    for chunk in bits.as_chunks::<8>().0 {
        let mut byte = 0u8;
        for &bit in chunk {
            byte = (byte << 1) | bit;
        }
        codewords.push(byte);
    }
    let pad = [0xECu8, 0x11u8];
    let mut pad_idx = 0;
    while codewords.len() < capacity {
        codewords.push(pad[pad_idx % 2]);
        pad_idx += 1;
    }
    codewords
}

fn gf_mul(mut a: u8, mut b: u8) -> u8 {
    let mut acc = 0u8;
    for _ in 0..8 {
        if (b & 1) != 0 {
            acc ^= a;
        }
        let carry = (a & 0x80) != 0;
        a <<= 1;
        if carry {
            a ^= 0x1D; // x^8 + x^4 + x^3 + x^2 + 1
        }
        b >>= 1;
    }
    acc
}

fn rs_generator(degree: usize) -> Vec<u8> {
    let mut poly = vec![0u8; degree];
    poly[degree - 1] = 1;
    let mut root = 1u8;
    for _ in 0..degree {
        for j in 0..degree {
            poly[j] = gf_mul(poly[j], root);
            if j + 1 < degree {
                poly[j] ^= poly[j + 1];
            }
        }
        root = gf_mul(root, 0x02);
    }
    poly
}

fn rs_remainder(data: &[u8], ec_len: usize) -> Vec<u8> {
    let gen = rs_generator(ec_len);
    let mut rem = vec![0u8; ec_len];
    for &byte in data {
        let factor = byte ^ rem[0];
        rem.rotate_left(1);
        rem[ec_len - 1] = 0;
        for (slot, &coeff) in rem.iter_mut().zip(gen.iter()) {
            *slot ^= gf_mul(coeff, factor);
        }
    }
    rem
}

fn interleave_with_ec(data: &[u8], spec: &VersionSpec) -> Vec<u8> {
    let total_blocks = spec.g1_blocks + spec.g2_blocks;
    let mut data_blocks: Vec<&[u8]> = Vec::with_capacity(total_blocks);
    let mut ec_blocks: Vec<Vec<u8>> = Vec::with_capacity(total_blocks);
    let mut offset = 0usize;
    for _ in 0..spec.g1_blocks {
        let slice = &data[offset..offset + spec.g1_data];
        offset += spec.g1_data;
        ec_blocks.push(rs_remainder(slice, spec.ec_per_block));
        data_blocks.push(slice);
    }
    for _ in 0..spec.g2_blocks {
        let slice = &data[offset..offset + spec.g2_data];
        offset += spec.g2_data;
        ec_blocks.push(rs_remainder(slice, spec.ec_per_block));
        data_blocks.push(slice);
    }

    let mut out = Vec::with_capacity(spec.total_codewords);
    let max_data = spec.g1_data.max(spec.g2_data);
    for i in 0..max_data {
        for block in &data_blocks {
            if i < block.len() {
                out.push(block[i]);
            }
        }
    }
    for i in 0..spec.ec_per_block {
        for block in &ec_blocks {
            out.push(block[i]);
        }
    }
    out
}

fn set_func(
    size: usize,
    x: isize,
    y: isize,
    dark: bool,
    modules: &mut [bool],
    is_function: &mut [bool],
) {
    if x >= 0 && y >= 0 && (x as usize) < size && (y as usize) < size {
        let idx = (y as usize) * size + (x as usize);
        modules[idx] = dark;
        is_function[idx] = true;
    }
}

fn draw_finder(
    size: usize,
    cx: isize,
    cy: isize,
    modules: &mut [bool],
    is_function: &mut [bool],
) {
    for dy in -4isize..=4 {
        for dx in -4isize..=4 {
            let dist = dx.abs().max(dy.abs());
            let dark = dist != 2 && dist != 4;
            set_func(size, cx + dx, cy + dy, dark, modules, is_function);
        }
    }
}

fn draw_alignment(
    size: usize,
    cx: isize,
    cy: isize,
    modules: &mut [bool],
    is_function: &mut [bool],
) {
    for dy in -2isize..=2 {
        for dx in -2isize..=2 {
            let dist = dx.abs().max(dy.abs());
            let dark = dist != 1;
            set_func(size, cx + dx, cy + dy, dark, modules, is_function);
        }
    }
}

fn alignment_positions(version: usize, size: usize) -> Vec<usize> {
    if version == 1 {
        return Vec::new();
    }
    let num_align = version / 7 + 2;
    let step = if version == 32 {
        26
    } else {
        (version * 4 + num_align * 2 + 1) / (num_align * 2 - 2) * 2
    };
    let mut pos = Vec::with_capacity(num_align);
    pos.push(6);
    let mut coord = size - 7;
    let mut tail = Vec::with_capacity(num_align - 1);
    for _ in 0..(num_align - 1) {
        tail.push(coord);
        coord = coord.saturating_sub(step);
    }
    tail.reverse();
    pos.extend(tail);
    pos
}

fn draw_function_patterns(
    version: usize,
    size: usize,
    modules: &mut [bool],
    is_function: &mut [bool],
) {
    // Timing patterns
    for i in 0..size {
        let dark = i % 2 == 0;
        set_func(size, 6, i as isize, dark, modules, is_function);
        set_func(size, i as isize, 6, dark, modules, is_function);
    }
    // Finder patterns
    let s = size as isize;
    draw_finder(size, 3, 3, modules, is_function);
    draw_finder(size, s - 4, 3, modules, is_function);
    draw_finder(size, 3, s - 4, modules, is_function);

    // Alignment patterns
    let coords = alignment_positions(version, size);
    let n = coords.len();
    for (i, &cy) in coords.iter().enumerate() {
        for (j, &cx) in coords.iter().enumerate() {
            let near_finder = (i == 0 && j == 0)
                || (i == 0 && j + 1 == n)
                || (i + 1 == n && j == 0);
            if !near_finder {
                draw_alignment(size, cx as isize, cy as isize, modules, is_function);
            }
        }
    }

    // Reserve format information areas (filled per mask later)
    for i in 0..=5 {
        set_func(size, 8, i, false, modules, is_function);
    }
    set_func(size, 8, 7, false, modules, is_function);
    set_func(size, 8, 8, false, modules, is_function);
    set_func(size, 7, 8, false, modules, is_function);
    for i in 0..=5 {
        set_func(size, i, 8, false, modules, is_function);
    }
    for i in 0..8 {
        set_func(size, s - 1 - i, 8, false, modules, is_function);
    }
    for i in 0..7 {
        set_func(size, 8, s - 1 - i, false, modules, is_function);
    }
    // Fixed dark module
    set_func(size, 8, s - 8, true, modules, is_function);

    // Version information blocks for version >= 7
    if version >= 7 {
        let mut rem = version as u32;
        for _ in 0..12 {
            rem = (rem << 1) ^ ((rem >> 11) * 0x1F25);
        }
        let bits = ((version as u32) << 12) | rem;
        for i in 0..18 {
            let dark = ((bits >> i) & 1) != 0;
            let a = (size - 11 + (i % 3)) as isize;
            let b = (i / 3) as isize;
            set_func(size, a, b, dark, modules, is_function);
            set_func(size, b, a, dark, modules, is_function);
        }
    }
}

fn draw_format_bits(size: usize, mask: u8, modules: &mut [bool]) {
    // Error correction level L format bits = 01
    let data = (0b01u32 << 3) | u32::from(mask & 0b111);
    let mut rem = data;
    for _ in 0..10 {
        rem = (rem << 1) ^ ((rem >> 9) * 0x537);
    }
    let bits = ((data << 10) | rem) ^ 0x5412;

    let mut set = |x: usize, y: usize, dark: bool| {
        modules[y * size + x] = dark;
    };

    for i in 0..=5 {
        set(8, i, ((bits >> i) & 1) != 0);
    }
    set(8, 7, ((bits >> 6) & 1) != 0);
    set(8, 8, ((bits >> 7) & 1) != 0);
    set(7, 8, ((bits >> 8) & 1) != 0);
    for i in 9..15 {
        set(14 - i, 8, ((bits >> i) & 1) != 0);
    }
    for i in 0..8 {
        set(size - 1 - i, 8, ((bits >> i) & 1) != 0);
    }
    for i in 8..15 {
        set(8, size - 15 + i, ((bits >> i) & 1) != 0);
    }
    set(8, size - 8, true);
}

fn draw_codewords(size: usize, data: &[u8], modules: &mut [bool], is_function: &[bool]) {
    let mut bit_idx = 0usize;
    let total_bits = data.len() * 8;
    let mut right = size as isize - 1;
    while right >= 1 {
        if right == 6 {
            right = 5;
        }
        for vert in 0..size {
            let upward = ((right + 1) & 2) == 0;
            let y = if upward { size - 1 - vert } else { vert };
            for j in 0..2 {
                let x = (right - j) as usize;
                let idx = y * size + x;
                if !is_function[idx] {
                    let dark = if bit_idx < total_bits {
                        ((data[bit_idx >> 3] >> (7 - (bit_idx & 7))) & 1) != 0
                    } else {
                        false
                    };
                    modules[idx] = dark;
                    bit_idx += 1;
                }
            }
        }
        right -= 2;
    }
}

fn apply_mask(size: usize, mask: u8, modules: &mut [bool], is_function: &[bool]) {
    for y in 0..size {
        for x in 0..size {
            let idx = y * size + x;
            if is_function[idx] {
                continue;
            }
            let invert = match mask {
                0 => (x + y) % 2 == 0,
                1 => y % 2 == 0,
                2 => x % 3 == 0,
                3 => (x + y) % 3 == 0,
                4 => (x / 3 + y / 2) % 2 == 0,
                5 => (x * y) % 2 + (x * y) % 3 == 0,
                6 => ((x * y) % 2 + (x * y) % 3) % 2 == 0,
                7 => ((x + y) % 2 + (x * y) % 3) % 2 == 0,
                _ => false,
            };
            if invert {
                modules[idx] = !modules[idx];
            }
        }
    }
}

fn compute_penalty(size: usize, modules: &[bool]) -> u32 {
    let mut penalty = 0u32;
    // Rule 1: adjacent same-color modules in rows and columns
    for y in 0..size {
        let mut run_color = modules[y * size];
        let mut run_len = 1u32;
        for x in 1..size {
            let color = modules[y * size + x];
            if color == run_color {
                run_len += 1;
                if run_len == 5 {
                    penalty += 3;
                } else if run_len > 5 {
                    penalty += 1;
                }
            } else {
                run_color = color;
                run_len = 1;
            }
        }
    }
    for x in 0..size {
        let mut run_color = modules[x];
        let mut run_len = 1u32;
        for y in 1..size {
            let color = modules[y * size + x];
            if color == run_color {
                run_len += 1;
                if run_len == 5 {
                    penalty += 3;
                } else if run_len > 5 {
                    penalty += 1;
                }
            } else {
                run_color = color;
                run_len = 1;
            }
        }
    }
    // Rule 2: 2x2 blocks of same color
    for y in 0..(size - 1) {
        for x in 0..(size - 1) {
            let c = modules[y * size + x];
            if c == modules[y * size + x + 1]
                && c == modules[(y + 1) * size + x]
                && c == modules[(y + 1) * size + x + 1]
            {
                penalty += 3;
            }
        }
    }
    // Rule 4: dark/light balance
    let dark_count = modules.iter().filter(|&&m| m).count();
    let total = modules.len();
    let k = ((dark_count * 20).abs_diff(total * 10)) / total;
    penalty += (k as u32) * 10;
    penalty
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn qr_svg_encodes_short_and_long_pairing_uris() {
        // 10 bytes fits Version 1-L (capacity 17 bytes -> 21 + 8 quiet = 29).
        let tiny_svg = render_qr_svg("cliora-v1!").unwrap();
        assert!(tiny_svg.starts_with("<svg "));
        assert!(tiny_svg.contains("viewBox=\"0 0 29 29\""));
        assert!(tiny_svg.ends_with("</svg>"));

        // 22 bytes fits Version 2-L (capacity 32 bytes -> 25 + 8 quiet = 33).
        let short_svg = render_qr_svg("cliora-pair://v1/hello").unwrap();
        assert!(short_svg.starts_with("<svg "));
        assert!(short_svg.contains("viewBox=\"0 0 33 33\""));
        assert!(short_svg.ends_with("</svg>"));

        let long_uri = format!("cliora-pair://v1/{}", "A".repeat(720));
        let (size, matrix) = encode_qr_matrix(long_uri.as_bytes()).unwrap();
        assert!(size >= 69); // ~740 bytes requires >= V13+
        // Top-left finder center (3,3) must always be dark.
        assert!(matrix[3 * size + 3]);
        // Top-right finder center (size-4, 3) must always be dark.
        assert!(matrix[3 * size + (size - 4)]);
        // Bottom-left finder center (3, size-4) must always be dark.
        assert!(matrix[(size - 4) * size + 3]);

        let svg = render_qr_svg(&long_uri).unwrap();
        assert!(svg.contains("<path d=\"M"));
        assert_eq!(svg, render_qr_svg(&long_uri).unwrap());
    }
}

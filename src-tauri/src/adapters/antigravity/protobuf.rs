//! Hand-rolled protobuf wire walker for Antigravity `gen_metadata` blobs.
//!
//! [RE] evidence (codeburn's reverse engineering of `agy` 1.2.x, cross-checked
//! against the documented schema; field numbers may drift in 1.3.x — 02 ADR-2
//! evidence policy): pure `std` varint/field walking with NO new crates, and
//! only the documented fields are ever decoded. Any structural mismatch —
//! truncated buffer, impossible wire type, or a documented field number that
//! arrives with an unexpected wire type — fails that value as a
//! [`Mismatch`]; the caller skips the row and marks the session partial
//! instead of guessing. Unknown field numbers are ordinary protobuf unknown
//! fields and are skipped harmlessly by wire type.

/// Structural mismatch: the blob does not match the documented schema.
#[derive(Debug, Eq, PartialEq)]
pub(crate) struct Mismatch;

/// One decoded protobuf field value. Fixed-width payloads are consumed for
/// walking but carry no documented meaning in this schema, so only their
/// shape is kept.
#[derive(Debug)]
pub(crate) enum Field<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
    Fixed32,
    Fixed64,
}

impl<'a> Field<'a> {
    /// Documented varint fields must arrive as varints; anything else is drift.
    pub(crate) fn as_varint(&self) -> Result<u64, Mismatch> {
        match self {
            Field::Varint(value) => Ok(*value),
            _ => Err(Mismatch),
        }
    }
    /// Repeated varints may be unpacked (legacy) or packed (current CLI).
    /// Documented submessage/string fields must arrive length-delimited. The
    /// returned slice borrows the underlying buffer, not the field handle.
    pub(crate) fn as_bytes(&self) -> Result<&'a [u8], Mismatch> {
        match self {
            Field::Bytes(bytes) => Ok(bytes),
            _ => Err(Mismatch),
        }
    }
}

pub(crate) struct Reader<'a> {
    data: &'a [u8],
    position: usize,
}

impl<'a> Reader<'a> {
    pub(crate) fn new(data: &'a [u8]) -> Self {
        Reader { data, position: 0 }
    }

    /// The first value of a packed repeated varint payload. An empty payload
    /// has none, and one that does not open as a varint yields none rather
    /// than failing the row: the value only lends the row a time.
    pub(crate) fn first_varint(data: &'a [u8]) -> Option<u64> {
        read_varint(data).ok().map(|(value, _)| value)
    }

    pub(crate) fn done(&self) -> bool {
        self.position >= self.data.len()
    }

    /// Reads the next (field number, wire type, value) triple. Wire types 3/4
    /// (legacy groups) are rejected: the documented schema never uses them.
    pub(crate) fn next(&mut self) -> Result<(u64, u8, Field<'a>), Mismatch> {
        let (tag, consumed) = read_varint(&self.data[self.position..])?;
        self.position += consumed;
        let number = tag >> 3;
        let wire = (tag & 0x07) as u8;
        if number == 0 {
            return Err(Mismatch);
        }
        let value = match wire {
            0 => {
                let (value, consumed) = read_varint(&self.data[self.position..])?;
                self.position += consumed;
                Field::Varint(value)
            }
            1 => {
                self.take(8)?;
                Field::Fixed64
            }
            2 => {
                let (length, consumed) = read_varint(&self.data[self.position..])?;
                self.position += consumed;
                let start = self.position;
                let length = usize::try_from(length).map_err(|_| Mismatch)?;
                let end = start.checked_add(length).ok_or(Mismatch)?;
                Field::Bytes(self.take_to(end)?)
            }
            5 => {
                self.take(4)?;
                Field::Fixed32
            }
            _ => return Err(Mismatch),
        };
        Ok((number, wire, value))
    }

    fn take(&mut self, length: usize) -> Result<&'a [u8], Mismatch> {
        let end = self.position.checked_add(length).ok_or(Mismatch)?;
        self.take_to(end)
    }

    fn take_to(&mut self, end: usize) -> Result<&'a [u8], Mismatch> {
        if end > self.data.len() {
            return Err(Mismatch);
        }
        let slice = &self.data[self.position..end];
        self.position = end;
        Ok(slice)
    }
}

fn read_varint(data: &[u8]) -> Result<(u64, usize), Mismatch> {
    let mut value: u64 = 0;
    let mut shift = 0u32;
    for (index, byte) in data.iter().enumerate() {
        if shift >= 64 {
            return Err(Mismatch);
        }
        let bits = u64::from(byte & 0x7f).checked_shl(shift).ok_or(Mismatch)?;
        value |= bits;
        if byte & 0x80 == 0 {
            return Ok((value, index + 1));
        }
        shift += 7;
    }
    // Ran out of bytes inside a varint: truncated blob.
    Err(Mismatch)
}

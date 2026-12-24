//! Full-duplex binary frame multiplexing protocol (`cliora-agent-v1`).
//!
//! Wire format for every frame (must stay byte-compatible with `remote-agent/src/protocol.rs`):
//! `[u32 BE payload_len][u8 frame_kind][u64 BE req_id][payload]`
//!
//! For `Req` and `Res` frames, `payload` carries JSON metadata followed by an
//! optional raw binary body without Base64 expansion:
//! `[u32 BE json_len][utf8_json_bytes][raw_binary_bytes]`

use std::io::{self, Read, Write};

use serde::{Deserialize, Serialize};

pub const PROTOCOL_VERSION: u32 = 1;
pub const PROTOCOL_NAME: &str = "cliora-agent-v1";
pub const FRAME_HEADER_LEN: usize = 13;
pub const MAX_FRAME_PAYLOAD: usize = 32 * 1024 * 1024;
pub const MAX_RPC_JSON_LEN: usize = 4 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
pub enum FrameKind {
    Hello = 1,
    Welcome = 2,
    Req = 3,
    Res = 4,
    Err = 5,
    Cancel = 6,
    Ping = 7,
    Pong = 8,
}

impl FrameKind {
    pub fn from_u8(value: u8) -> Option<Self> {
        match value {
            1 => Some(Self::Hello),
            2 => Some(Self::Welcome),
            3 => Some(Self::Req),
            4 => Some(Self::Res),
            5 => Some(Self::Err),
            6 => Some(Self::Cancel),
            7 => Some(Self::Ping),
            8 => Some(Self::Pong),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Frame {
    pub kind: FrameKind,
    pub req_id: u64,
    pub payload: Vec<u8>,
}

impl Frame {
    pub fn new(kind: FrameKind, req_id: u64, payload: Vec<u8>) -> Self {
        Self {
            kind,
            req_id,
            payload,
        }
    }

    pub fn json<T: Serialize>(kind: FrameKind, req_id: u64, value: &T) -> io::Result<Self> {
        let payload = serde_json::to_vec(value)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
        if payload.len() > MAX_FRAME_PAYLOAD {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!(
                    "JSON frame payload exceeds limit ({} > {MAX_FRAME_PAYLOAD})",
                    payload.len()
                ),
            ));
        }
        Ok(Self {
            kind,
            req_id,
            payload,
        })
    }

    pub fn hello(req_id: u64, client_version: impl Into<String>) -> io::Result<Self> {
        Self::json(
            FrameKind::Hello,
            req_id,
            &HelloMessage {
                protocol: PROTOCOL_VERSION,
                client_version: Some(client_version.into()),
            },
        )
    }

    pub fn rpc_req<T: Serialize>(
        req_id: u64,
        method: &str,
        params: &T,
        binary: &[u8],
    ) -> io::Result<Self> {
        let meta = RpcRequestMeta {
            method: method.to_owned(),
            params: serde_json::to_value(params)
                .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?,
        };
        let payload = encode_rpc_payload(&meta, binary)?;
        Ok(Self {
            kind: FrameKind::Req,
            req_id,
            payload,
        })
    }

    pub fn rpc_res<T: Serialize>(req_id: u64, meta: &T, binary: &[u8]) -> io::Result<Self> {
        let payload = encode_rpc_payload(meta, binary)?;
        Ok(Self {
            kind: FrameKind::Res,
            req_id,
            payload,
        })
    }

    pub fn rpc_err(req_id: u64, error: &RpcError) -> io::Result<Self> {
        Self::json(FrameKind::Err, req_id, error)
    }

    pub fn cancel(req_id: u64) -> Self {
        Self::new(FrameKind::Cancel, req_id, Vec::new())
    }

    pub fn ping(req_id: u64, payload: Vec<u8>) -> Self {
        Self::new(FrameKind::Ping, req_id, payload)
    }
}

pub fn write_frame<W: Write>(writer: &mut W, frame: &Frame) -> io::Result<()> {
    if frame.payload.len() > MAX_FRAME_PAYLOAD {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!(
                "frame payload exceeds limit ({} > {MAX_FRAME_PAYLOAD})",
                frame.payload.len()
            ),
        ));
    }
    let mut header = [0u8; FRAME_HEADER_LEN];
    let len = u32::try_from(frame.payload.len())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "frame payload length overflow"))?;
    header[0..4].copy_from_slice(&len.to_be_bytes());
    header[4] = frame.kind as u8;
    header[5..13].copy_from_slice(&frame.req_id.to_be_bytes());
    writer.write_all(&header)?;
    if !frame.payload.is_empty() {
        writer.write_all(&frame.payload)?;
    }
    Ok(())
}

/// Reads a single frame. Returns `Ok(None)` on clean EOF at a frame boundary.
pub fn read_frame<R: Read>(reader: &mut R) -> io::Result<Option<Frame>> {
    let mut header = [0u8; FRAME_HEADER_LEN];
    let mut read_so_far = 0usize;
    while read_so_far < FRAME_HEADER_LEN {
        match reader.read(&mut header[read_so_far..]) {
            Ok(0) => {
                if read_so_far == 0 {
                    return Ok(None);
                }
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "truncated frame header",
                ));
            }
            Ok(n) => read_so_far += n,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
    let payload_len = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
    if payload_len > MAX_FRAME_PAYLOAD {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("frame payload exceeds limit ({payload_len} > {MAX_FRAME_PAYLOAD})"),
        ));
    }
    let kind = FrameKind::from_u8(header[4]).ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("unknown frame kind: {}", header[4]),
        )
    })?;
    let req_id = u64::from_be_bytes([
        header[5], header[6], header[7], header[8], header[9], header[10], header[11], header[12],
    ]);
    let mut payload = vec![0u8; payload_len];
    if payload_len > 0 {
        reader.read_exact(&mut payload)?;
    }
    Ok(Some(Frame {
        kind,
        req_id,
        payload,
    }))
}

pub fn encode_rpc_payload<T: Serialize>(meta: &T, binary: &[u8]) -> io::Result<Vec<u8>> {
    let json = serde_json::to_vec(meta)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    if json.len() > MAX_RPC_JSON_LEN {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "RPC JSON metadata exceeds limit",
        ));
    }
    let total = 4usize
        .checked_add(json.len())
        .and_then(|n| n.checked_add(binary.len()))
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "RPC payload size overflow"))?;
    if total > MAX_FRAME_PAYLOAD {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("RPC payload exceeds 32 MiB frame limit ({total})"),
        ));
    }
    let mut out = Vec::with_capacity(total);
    let json_len = u32::try_from(json.len())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "JSON length overflow"))?;
    out.extend_from_slice(&json_len.to_be_bytes());
    out.extend_from_slice(&json);
    out.extend_from_slice(binary);
    Ok(out)
}

pub fn decode_rpc_payload(payload: &[u8]) -> io::Result<(&[u8], &[u8])> {
    if payload.len() < 4 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "RPC payload missing JSON length prefix",
        ));
    }
    let json_len = u32::from_be_bytes([payload[0], payload[1], payload[2], payload[3]]) as usize;
    if json_len > MAX_RPC_JSON_LEN {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "RPC JSON metadata exceeds limit",
        ));
    }
    let end = 4usize
        .checked_add(json_len)
        .filter(|end| *end <= payload.len())
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "RPC JSON metadata length exceeds payload",
            )
        })?;
    Ok((&payload[4..end], &payload[end..]))
}

#[derive(Clone, Debug, Serialize, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HelloMessage {
    pub protocol: u32,
    #[serde(default)]
    pub client_version: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WelcomeMessage {
    pub protocol: u32,
    pub agent_version: String,
    pub os: String,
    pub arch: String,
    pub system: String,
    pub identity: String,
    pub home: String,
    pub app_data: Option<String>,
    pub local_app_data: Option<String>,
    pub program_data: Option<String>,
    pub path_sep: String,
    pub drives: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RpcRequestMeta {
    pub method: String,
    #[serde(default)]
    pub params: serde_json::Value,
}

#[derive(Clone, Debug, Serialize, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RpcError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<serde_json::Value>,
}

#[derive(Clone, Debug)]
pub struct RpcResponse {
    pub meta: serde_json::Value,
    pub binary: Vec<u8>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn frame_roundtrip_and_binary_rpc_payload() {
        let mut wire = Vec::new();
        let hello = Frame::hello(0, "0.4.189").unwrap();
        let req = Frame::rpc_req(
            9,
            "upload.put_batch",
            &serde_json::json!({"dir": "/tmp"}),
            b"\x00\x01\xfe\xff",
        )
        .unwrap();
        let cancel = Frame::cancel(9);
        write_frame(&mut wire, &hello).unwrap();
        write_frame(&mut wire, &req).unwrap();
        write_frame(&mut wire, &cancel).unwrap();

        let mut cursor = Cursor::new(wire);
        let decoded_hello = read_frame(&mut cursor).unwrap().unwrap();
        assert_eq!(decoded_hello.kind, FrameKind::Hello);
        let msg: HelloMessage = serde_json::from_slice(&decoded_hello.payload).unwrap();
        assert_eq!(msg.protocol, PROTOCOL_VERSION);
        assert_eq!(msg.client_version.as_deref(), Some("0.4.189"));

        let decoded_req = read_frame(&mut cursor).unwrap().unwrap();
        assert_eq!(decoded_req.kind, FrameKind::Req);
        assert_eq!(decoded_req.req_id, 9);
        let (meta_bytes, binary) = decode_rpc_payload(&decoded_req.payload).unwrap();
        let meta: RpcRequestMeta = serde_json::from_slice(meta_bytes).unwrap();
        assert_eq!(meta.method, "upload.put_batch");
        assert_eq!(binary, b"\x00\x01\xfe\xff");

        let decoded_cancel = read_frame(&mut cursor).unwrap().unwrap();
        assert_eq!(decoded_cancel, cancel);
        assert_eq!(read_frame(&mut cursor).unwrap(), None);
    }

    #[test]
    fn rejects_invalid_or_truncated_frames() {
        let mut oversized = [0u8; FRAME_HEADER_LEN];
        oversized[0..4].copy_from_slice(&((MAX_FRAME_PAYLOAD as u32) + 1).to_be_bytes());
        oversized[4] = FrameKind::Ping as u8;
        assert_eq!(
            read_frame(&mut Cursor::new(oversized)).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );

        let mut bad_kind = [0u8; FRAME_HEADER_LEN];
        bad_kind[4] = 99;
        assert_eq!(
            read_frame(&mut Cursor::new(bad_kind)).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );

        assert_eq!(
            read_frame(&mut Cursor::new(&[0u8, 1, 2])).unwrap_err().kind(),
            io::ErrorKind::UnexpectedEof
        );
    }
}

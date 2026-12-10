use std::fmt;
use std::io::{self, Read, Write};

pub const OPCODE_CONTINUATION: u8 = 0x0;
pub const OPCODE_TEXT: u8 = 0x1;
pub const OPCODE_BINARY: u8 = 0x2;
pub const OPCODE_CLOSE: u8 = 0x8;
pub const OPCODE_PING: u8 = 0x9;
pub const OPCODE_PONG: u8 = 0xA;

const WEBSOCKET_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const BASE64_ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

#[derive(Debug)]
pub enum WsError {
    Eof,
    Io(io::Error),
    Protocol(&'static str),
    TooLarge,
}

impl fmt::Display for WsError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            WsError::Eof => write!(formatter, "connection closed"),
            WsError::Io(error) => write!(formatter, "{error}"),
            WsError::Protocol(message) => write!(formatter, "{message}"),
            WsError::TooLarge => write!(formatter, "message too large"),
        }
    }
}

impl std::error::Error for WsError {}

impl From<io::Error> for WsError {
    fn from(error: io::Error) -> Self {
        WsError::Io(error)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawFrame {
    pub fin: bool,
    pub opcode: u8,
    pub payload: Vec<u8>,
}

pub struct FrameReader<R: Read> {
    reader: R,
}

impl<R: Read> FrameReader<R> {
    pub fn new(reader: R) -> Self {
        FrameReader { reader }
    }

    pub fn read_frame(&mut self, max_payload: usize) -> Result<RawFrame, WsError> {
        let mut first = [0u8; 1];
        let read_count = self.reader.read(&mut first)?;

        if read_count == 0 {
            return Err(WsError::Eof);
        }

        let mut second = [0u8; 1];
        self.reader.read_exact(&mut second)?;

        let fin = first[0] & 0x80 != 0;
        let reserved = first[0] & 0x70;
        let opcode = first[0] & 0x0F;
        let masked = second[0] & 0x80 != 0;
        let length_code = second[0] & 0x7F;

        if reserved != 0 {
            return Err(WsError::Protocol("reserved bits are set"));
        }

        if !is_known_opcode(opcode) {
            return Err(WsError::Protocol("unknown opcode"));
        }

        if !masked {
            return Err(WsError::Protocol("client frame is not masked"));
        }

        let payload_length = self.read_payload_length(length_code)?;

        if is_control_opcode(opcode) && (!fin || payload_length > 125) {
            return Err(WsError::Protocol("invalid control frame"));
        }

        if payload_length > max_payload {
            self.drain_oversized_payload(payload_length)?;
            return Err(WsError::TooLarge);
        }

        let mut mask_key = [0u8; 4];
        self.reader.read_exact(&mut mask_key)?;

        let mut payload = vec![0u8; payload_length];
        self.reader.read_exact(&mut payload)?;

        for (index, byte) in payload.iter_mut().enumerate() {
            *byte ^= mask_key[index % 4];
        }

        Ok(RawFrame { fin, opcode, payload })
    }

    fn drain_oversized_payload(&mut self, payload_length: usize) -> Result<(), WsError> {
        if payload_length > 256 * 1024 {
            return Ok(());
        }

        let mut mask_key = [0u8; 4];
        self.reader.read_exact(&mut mask_key)?;
        let mut remaining = payload_length;
        let mut buffer = [0u8; 8192];

        while remaining > 0 {
            let chunk = remaining.min(buffer.len());
            self.reader.read_exact(&mut buffer[..chunk])?;
            remaining -= chunk;
        }

        Ok(())
    }

    fn read_payload_length(&mut self, length_code: u8) -> Result<usize, WsError> {
        match length_code {
            126 => {
                let mut bytes = [0u8; 2];
                self.reader.read_exact(&mut bytes)?;
                Ok(u16::from_be_bytes(bytes) as usize)
            }
            127 => {
                let mut bytes = [0u8; 8];
                self.reader.read_exact(&mut bytes)?;
                let length = u64::from_be_bytes(bytes);

                if length > usize::MAX as u64 {
                    return Err(WsError::TooLarge);
                }

                Ok(length as usize)
            }
            _ => Ok(length_code as usize),
        }
    }
}

pub fn is_control_opcode(opcode: u8) -> bool {
    opcode >= OPCODE_CLOSE
}

fn is_known_opcode(opcode: u8) -> bool {
    matches!(opcode, OPCODE_CONTINUATION | OPCODE_TEXT | OPCODE_BINARY | OPCODE_CLOSE | OPCODE_PING | OPCODE_PONG)
}

pub fn encode_frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(payload.len() + 10);
    frame.push(0x80 | opcode);

    if payload.len() < 126 {
        frame.push(payload.len() as u8);
    } else if payload.len() <= u16::MAX as usize {
        frame.push(126);
        frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    } else {
        frame.push(127);
        frame.extend_from_slice(&(payload.len() as u64).to_be_bytes());
    }

    frame.extend_from_slice(payload);
    frame
}

pub fn write_frame<W: Write>(writer: &mut W, opcode: u8, payload: &[u8]) -> io::Result<()> {
    writer.write_all(&encode_frame(opcode, payload))?;
    writer.flush()
}

pub fn accept_key(client_key: &str) -> String {
    let mut input = String::with_capacity(client_key.len() + WEBSOCKET_GUID.len());
    input.push_str(client_key);
    input.push_str(WEBSOCKET_GUID);
    base64_encode(&sha1(input.as_bytes()))
}

pub fn base64_encode(input: &[u8]) -> String {
    let mut output = String::with_capacity(input.len().div_ceil(3) * 4);

    for chunk in input.chunks(3) {
        let first = chunk[0] as u32;
        let second = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let third = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (first << 16) | (second << 8) | third;

        output.push(BASE64_ALPHABET[(triple >> 18) as usize & 63] as char);
        output.push(BASE64_ALPHABET[(triple >> 12) as usize & 63] as char);
        output.push(if chunk.len() > 1 { BASE64_ALPHABET[(triple >> 6) as usize & 63] as char } else { '=' });
        output.push(if chunk.len() > 2 { BASE64_ALPHABET[triple as usize & 63] as char } else { '=' });
    }

    output
}

pub fn sha1(input: &[u8]) -> [u8; 20] {
    let mut state: [u32; 5] = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];
    let bit_length = (input.len() as u64) * 8;
    let mut padded = Vec::with_capacity(input.len() + 72);
    padded.extend_from_slice(input);
    padded.push(0x80);

    while padded.len() % 64 != 56 {
        padded.push(0);
    }

    padded.extend_from_slice(&bit_length.to_be_bytes());

    for block in padded.as_chunks::<64>().0 {
        let mut words = [0u32; 80];

        for (word, bytes) in words.iter_mut().take(16).zip(block.as_chunks::<4>().0) {
            *word = u32::from_be_bytes(*bytes);
        }

        for index in 16..80 {
            words[index] = (words[index - 3] ^ words[index - 8] ^ words[index - 14] ^ words[index - 16]).rotate_left(1);
        }

        let (mut a, mut b, mut c, mut d, mut e) = (state[0], state[1], state[2], state[3], state[4]);

        for (index, word) in words.iter().enumerate() {
            let (function, constant) = match index {
                0..=19 => ((b & c) | ((!b) & d), 0x5A827999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDC),
                _ => (b ^ c ^ d, 0xCA62C1D6),
            };

            let next = a.rotate_left(5).wrapping_add(function).wrapping_add(e).wrapping_add(constant).wrapping_add(*word);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = next;
        }

        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
    }

    let mut digest = [0u8; 20];

    for (index, value) in state.iter().enumerate() {
        digest[index * 4..index * 4 + 4].copy_from_slice(&value.to_be_bytes());
    }

    digest
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn masked_frame(fin: bool, opcode: u8, payload: &[u8]) -> Vec<u8> {
        let mask_key = [0x11u8, 0x22, 0x33, 0x44];
        let mut frame = vec![(if fin { 0x80 } else { 0 }) | opcode];

        if payload.len() < 126 {
            frame.push(0x80 | payload.len() as u8);
        } else {
            frame.push(0x80 | 126);
            frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
        }

        frame.extend_from_slice(&mask_key);

        for (index, byte) in payload.iter().enumerate() {
            frame.push(byte ^ mask_key[index % 4]);
        }

        frame
    }

    #[test]
    fn sha1_matches_known_vector() {
        let digest = sha1(b"abc");
        let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(hex, "a9993e364706816aba3e25717850c26c9cd0d89d");
    }

    #[test]
    fn accept_key_matches_rfc6455_example() {
        assert_eq!(accept_key("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
    }

    #[test]
    fn base64_encodes_padding_cases() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
    }

    #[test]
    fn reads_masked_text_frame() {
        let bytes = masked_frame(true, OPCODE_TEXT, b"hello");
        let mut reader = FrameReader::new(Cursor::new(bytes));
        let frame = reader.read_frame(1024).unwrap();
        assert_eq!(frame.payload, b"hello");
        assert_eq!(frame.opcode, OPCODE_TEXT);
        assert!(frame.fin);
    }

    #[test]
    fn reads_extended_length_frame() {
        let payload = vec![b'x'; 300];
        let bytes = masked_frame(true, OPCODE_TEXT, &payload);
        let mut reader = FrameReader::new(Cursor::new(bytes));
        let frame = reader.read_frame(1024).unwrap();
        assert_eq!(frame.payload, payload);
    }

    #[test]
    fn rejects_unmasked_frame() {
        let bytes = vec![0x81, 0x02, b'h', b'i'];
        let mut reader = FrameReader::new(Cursor::new(bytes));
        assert!(matches!(reader.read_frame(1024), Err(WsError::Protocol(_))));
    }

    #[test]
    fn rejects_oversized_frame() {
        let bytes = masked_frame(true, OPCODE_TEXT, &vec![b'x'; 2048]);
        let mut reader = FrameReader::new(Cursor::new(bytes));
        assert!(matches!(reader.read_frame(1024), Err(WsError::TooLarge)));
    }

    #[test]
    fn encodes_server_frame_lengths() {
        assert_eq!(encode_frame(OPCODE_TEXT, b"hi"), vec![0x81, 2, b'h', b'i']);
        let medium = encode_frame(OPCODE_TEXT, &[0u8; 126]);
        assert_eq!(&medium[..4], &[0x81, 126, 0, 126]);
        let large = encode_frame(OPCODE_TEXT, &[0u8; 65536]);
        assert_eq!(large[1], 127);
    }
}

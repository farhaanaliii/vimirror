use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, Shutdown, SocketAddr, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

use vimirror_core::server::{Config, Server, ServerHandle};

struct TestServer {
    address: SocketAddr,
    shutdown: Arc<AtomicBool>,
    handle: ServerHandle,
    thread: Option<JoinHandle<()>>,
}

impl TestServer {
    fn start() -> TestServer {
        TestServer::start_with_config(Config::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0))
    }

    fn start_with_config(config: Config) -> TestServer {
        let server = Server::bind(config).unwrap();
        let address = server.local_addr().unwrap();
        let shutdown = server.shutdown_handle();
        let handle = server.handle().unwrap();
        let thread = std::thread::spawn(move || {
            server.run().unwrap();
        });

        TestServer {
            address,
            shutdown,
            handle,
            thread: Some(thread),
        }
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::SeqCst);

        if let Some(thread) = self.thread.take() {
            thread.join().unwrap();
        }
    }
}

struct WsClient {
    stream: TcpStream,
}

impl WsClient {
    fn connect(address: SocketAddr, path: &str, origin: Option<&str>) -> Result<WsClient, String> {
        let mut stream = TcpStream::connect(address).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        stream.set_write_timeout(Some(Duration::from_secs(5))).unwrap();

        let mut request =
            format!("GET {path} HTTP/1.1\r\nHost: {address}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n");

        if let Some(origin) = origin {
            request.push_str(&format!("Origin: {origin}\r\n"));
        }

        request.push_str("\r\n");
        stream.write_all(request.as_bytes()).unwrap();

        let head = read_head(&mut stream);

        if !head.starts_with("HTTP/1.1 101") {
            return Err(head);
        }

        assert!(head.contains("Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo="), "bad handshake head: {head}");
        Ok(WsClient { stream })
    }

    fn send_text(&mut self, text: &str) {
        self.send_frame(true, 0x1, text.as_bytes()).unwrap();
    }

    fn send_frame(&mut self, fin: bool, opcode: u8, payload: &[u8]) -> std::io::Result<()> {
        let mask_key = [0x37u8, 0xFA, 0x21, 0x3D];
        let mut frame = vec![(if fin { 0x80 } else { 0 }) | opcode];

        if payload.len() < 126 {
            frame.push(0x80 | payload.len() as u8);
        } else if payload.len() <= u16::MAX as usize {
            frame.push(0x80 | 126);
            frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
        } else {
            frame.push(0x80 | 127);
            frame.extend_from_slice(&(payload.len() as u64).to_be_bytes());
        }

        frame.extend_from_slice(&mask_key);

        for (index, byte) in payload.iter().enumerate() {
            frame.push(byte ^ mask_key[index % 4]);
        }

        self.stream.write_all(&frame)?;
        self.stream.flush()
    }

    fn recv_frame(&mut self) -> (u8, Vec<u8>) {
        let mut header = [0u8; 2];
        self.stream.read_exact(&mut header).unwrap();
        let opcode = header[0] & 0x0F;
        assert_eq!(header[1] & 0x80, 0, "server frame must not be masked");
        let length_code = header[1] & 0x7F;

        let length = match length_code {
            126 => {
                let mut bytes = [0u8; 2];
                self.stream.read_exact(&mut bytes).unwrap();
                u16::from_be_bytes(bytes) as usize
            }
            127 => {
                let mut bytes = [0u8; 8];
                self.stream.read_exact(&mut bytes).unwrap();
                u64::from_be_bytes(bytes) as usize
            }
            _ => length_code as usize,
        };

        let mut payload = vec![0u8; length];
        self.stream.read_exact(&mut payload).unwrap();
        (opcode, payload)
    }

    fn recv_text(&mut self) -> String {
        let (opcode, payload) = self.recv_frame();
        assert_eq!(opcode, 0x1, "expected text frame");
        String::from_utf8(payload).unwrap()
    }

    fn close(mut self) {
        let _ = self.send_frame(true, 0x8, &1000u16.to_be_bytes());
        let _ = self.stream.shutdown(Shutdown::Both);
    }
}

fn read_head(stream: &mut TcpStream) -> String {
    let mut bytes = Vec::new();

    loop {
        let mut byte = [0u8; 1];
        let read_count = stream.read(&mut byte).unwrap();

        if read_count == 0 {
            break;
        }

        bytes.push(byte[0]);

        if bytes.ends_with(b"\r\n\r\n") {
            break;
        }
    }

    String::from_utf8(bytes).unwrap()
}

fn http_get(address: SocketAddr, path: &str) -> String {
    let mut stream = TcpStream::connect(address).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let request = format!("GET {path} HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n");
    stream.write_all(request.as_bytes()).unwrap();

    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    response
}

#[test]
fn health_and_unknown_routes() {
    let server = TestServer::start();
    let health = http_get(server.address, "/health");
    assert!(health.starts_with("HTTP/1.1 200"), "health response: {health}");
    assert!(health.contains("\"service\":\"vimirror\""), "health response: {health}");
    assert!(health.contains("\"instance\":\""), "health response: {health}");
    assert!(health.contains("\"rooms\":0"), "health response: {health}");
    assert!(health.contains("\"connections\":"), "health response: {health}");

    let missing = http_get(server.address, "/nope");
    assert!(missing.starts_with("HTTP/1.1 404"), "missing response: {missing}");
}

#[test]
fn host_and_viewer_relay_signal_verbatim() {
    let server = TestServer::start();
    let mut host = WsClient::connect(server.address, "/ws?room=ABCD-EFGH&role=host&name=PC", None).unwrap();
    assert!(
        host.recv_text().contains("\"type\":\"joined\",\"role\":\"host\",\"room\":\"ABCD-EFGH\",\"instance\":\""),
        "joined must confirm registration and server instance"
    );

    let mut viewer = WsClient::connect(
        server.address,
        "/ws?room=ABCD-EFGH&role=viewer&name=Laptop",
        Some("chrome-extension://abcdefghijklmnopabcdefghijklmnop"),
    )
    .unwrap();
    assert!(
        viewer.recv_text().contains("\"type\":\"joined\",\"role\":\"viewer\",\"room\":\"ABCD-EFGH\",\"instance\":\""),
        "joined must confirm registration and server instance"
    );
    assert_eq!(viewer.recv_text(), "{\"type\":\"peer-joined\",\"role\":\"host\",\"name\":\"PC\"}");
    assert_eq!(host.recv_text(), "{\"type\":\"peer-joined\",\"role\":\"viewer\",\"name\":\"Laptop\"}");

    let request_signal = "{\"type\":\"signal\",\"data\":{\"kind\":\"join-request\",\"name\":\"Laptop\"}}";
    viewer.send_text(request_signal);
    assert_eq!(host.recv_text(), request_signal);

    let offer_signal = "{\"type\":\"signal\",\"data\":{\"kind\":\"offer\",\"sdp\":\"v=0  odd  spacing\"}}";
    host.send_text(offer_signal);
    assert_eq!(viewer.recv_text(), offer_signal);

    viewer.close();
    assert_eq!(host.recv_text(), "{\"type\":\"peer-left\",\"role\":\"viewer\"}");
    host.close();
}

#[test]
fn second_host_is_refused_room_full() {
    let server = TestServer::start();
    let mut host = WsClient::connect(server.address, "/ws?room=ABCD-EFGH&role=host&name=PC", None).unwrap();
    assert!(
        host.recv_text().contains("\"type\":\"joined\",\"role\":\"host\",\"room\":\"ABCD-EFGH\",\"instance\":\""),
        "joined must confirm registration and server instance"
    );

    let mut second = WsClient::connect(server.address, "/ws?room=ABCD-EFGH&role=host&name=Other", None).unwrap();
    assert_eq!(second.recv_text(), "{\"type\":\"error\",\"code\":\"room_full\",\"message\":\"room is full\"}");
    let (opcode, payload) = second.recv_frame();
    assert_eq!(opcode, 0x8);
    assert_eq!(payload, 1008u16.to_be_bytes());
    host.close();
}

#[test]
fn host_leaving_deletes_room_and_closes_viewer() {
    let server = TestServer::start();
    let mut host = WsClient::connect(server.address, "/ws?room=ABCD-EFGH&role=host&name=PC", None).unwrap();
    host.recv_text();
    let mut viewer = WsClient::connect(server.address, "/ws?room=ABCD-EFGH&role=viewer&name=Laptop", None).unwrap();
    viewer.recv_text();
    viewer.recv_text();
    host.recv_text();
    assert_eq!(server.handle.snapshot().rooms.len(), 1);

    host.close();
    assert_eq!(viewer.recv_text(), "{\"type\":\"room-closed\",\"room\":\"ABCD-EFGH\"}");
    let (opcode, payload) = viewer.recv_frame();
    assert_eq!(opcode, 0x8);
    assert_eq!(payload, 1000u16.to_be_bytes());
    assert!(server.handle.snapshot().rooms.is_empty(), "old room must be deleted immediately");

    let mut stale_viewer = WsClient::connect(server.address, "/ws?room=ABCD-EFGH&role=viewer&name=Laptop", None).unwrap();
    assert_eq!(stale_viewer.recv_text(), "{\"type\":\"error\",\"code\":\"room_not_found\",\"message\":\"room not found\"}");
    assert!(server.handle.snapshot().rooms.is_empty(), "stale viewer must not recreate the old room");
}

#[test]
fn viewer_without_host_is_refused_and_creates_no_room() {
    let server = TestServer::start();
    let mut viewer = WsClient::connect(server.address, "/ws?room=WXYZ-2345&role=viewer&name=Laptop", None).unwrap();
    assert_eq!(viewer.recv_text(), "{\"type\":\"error\",\"code\":\"room_not_found\",\"message\":\"room not found\"}");
    let (opcode, payload) = viewer.recv_frame();
    assert_eq!(opcode, 0x8);
    assert_eq!(payload, 1008u16.to_be_bytes());
    assert!(server.handle.snapshot().rooms.is_empty());
}

#[test]
fn foreign_origin_and_invalid_join_are_rejected() {
    let server = TestServer::start();
    let rejected = WsClient::connect(server.address, "/ws?room=ABCD-EFGH&role=host&name=PC", Some("https://example.com"));
    assert!(rejected.err().unwrap().starts_with("HTTP/1.1 403"));

    let invalid_role = WsClient::connect(server.address, "/ws?room=ABCD-EFGH&role=admin&name=PC", None);
    assert!(invalid_role.err().unwrap().starts_with("HTTP/1.1 400"));

    let missing_name = WsClient::connect(server.address, "/ws?room=ABCD-EFGH&role=host", None);
    assert!(missing_name.err().unwrap().starts_with("HTTP/1.1 400"));
}

#[test]
fn ping_gets_pong_and_fragmented_signal_relays() {
    let server = TestServer::start();
    let mut host = WsClient::connect(server.address, "/ws?room=WXYZ-2345&role=host&name=PC", None).unwrap();
    host.recv_text();
    let mut viewer = WsClient::connect(server.address, "/ws?room=WXYZ-2345&role=viewer&name=Laptop", None).unwrap();
    viewer.recv_text();
    viewer.recv_text();
    host.recv_text();

    viewer.send_frame(true, 0x9, b"ping-data").unwrap();
    let (opcode, payload) = viewer.recv_frame();
    assert_eq!(opcode, 0xA);
    assert_eq!(payload, b"ping-data");

    viewer.send_frame(false, 0x1, b"{\"type\":\"signal\",\"data\":").unwrap();
    viewer.send_frame(true, 0x0, b"{\"kind\":\"bye\"}}").unwrap();
    assert_eq!(host.recv_text(), "{\"type\":\"signal\",\"data\":{\"kind\":\"bye\"}}");

    viewer.close();
    host.close();
}

#[test]
fn oversized_message_is_rejected() {
    let server = TestServer::start();
    let mut host = WsClient::connect(server.address, "/ws?room=ABCD-EFGH&role=host&name=PC", None).unwrap();
    host.recv_text();

    let payload = vec![b'x'; 64 * 1024 + 1];
    let _ = host.send_frame(true, 0x1, &payload);
    assert_eq!(host.recv_text(), "{\"type\":\"error\",\"code\":\"message_too_large\",\"message\":\"message too large\"}");
    let (opcode, payload) = host.recv_frame();
    assert_eq!(opcode, 0x8);
    assert_eq!(payload, 1009u16.to_be_bytes());
}

#[test]
fn signal_without_peer_reports_error() {
    let server = TestServer::start();
    let mut host = WsClient::connect(server.address, "/ws?room=ABCD-EFGH&role=host&name=PC", None).unwrap();
    host.recv_text();
    host.send_text("{\"type\":\"signal\",\"data\":{\"kind\":\"offer\",\"sdp\":\"x\"}}");
    assert_eq!(host.recv_text(), "{\"type\":\"error\",\"code\":\"peer_not_connected\",\"message\":\"peer is not connected\"}");
    host.close();
}

#[test]
fn binary_relay_frames_reach_the_peer() {
    let server = TestServer::start();
    let mut host = WsClient::connect(server.address, "/ws?room=ABCD-EFGH&role=host&name=PC", None).unwrap();
    host.recv_text();
    let mut viewer = WsClient::connect(server.address, "/ws?room=ABCD-EFGH&role=viewer&name=Laptop", None).unwrap();
    viewer.recv_text();
    viewer.recv_text();
    host.recv_text();

    let chunk = vec![7u8; 80 * 1024];
    host.send_frame(true, 0x2, &chunk).unwrap();
    let (opcode, payload) = viewer.recv_frame();
    assert_eq!(opcode, 0x2);
    assert_eq!(payload, chunk);

    viewer.close();
    host.close();
}

#[test]
fn web_viewer_is_served_and_traversal_is_refused() {
    let web_dir = std::env::temp_dir().join(format!("vimirror-web-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&web_dir);
    std::fs::create_dir_all(web_dir.join("scripts")).unwrap();
    std::fs::write(web_dir.join("index.html"), "<title>ViMirror Web Viewer</title>").unwrap();
    std::fs::write(web_dir.join("scripts").join("viewer.js"), "viewer();").unwrap();
    let mut config = Config::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);
    config.web_dir = web_dir.clone();
    let server = TestServer::start_with_config(config);

    let redirect = http_get(server.address, "/viewer?room=ABCD-EFGH");
    assert!(redirect.starts_with("HTTP/1.1 308"), "redirect response: {redirect}");
    assert!(redirect.contains("Location: /viewer/?room=ABCD-EFGH"), "redirect response: {redirect}");

    let index = http_get(server.address, "/viewer/");
    assert!(index.starts_with("HTTP/1.1 200"), "index response: {index}");
    assert!(index.contains("text/html"), "index response: {index}");
    assert!(index.contains("ViMirror Web Viewer"), "index response: {index}");

    let script = http_get(server.address, "/viewer/scripts/viewer.js");
    assert!(script.starts_with("HTTP/1.1 200"), "script response: {script}");
    assert!(script.contains("viewer();"), "script response: {script}");

    let traversal = http_get(server.address, "/viewer/../Cargo.toml");
    assert!(traversal.starts_with("HTTP/1.1 404"), "traversal response: {traversal}");

    let origin = format!("http://{}", server.address);
    let mut host = WsClient::connect(server.address, "/ws?room=ABCD-EFGH&role=host&name=PC", None).unwrap();
    host.recv_text();
    let mut viewer = WsClient::connect(server.address, "/ws?room=ABCD-EFGH&role=viewer&name=Web", Some(&origin)).unwrap();
    assert!(viewer.recv_text().contains("\"joined\""));
    viewer.close();
    host.close();
    drop(server);
    let _ = std::fs::remove_dir_all(&web_dir);
}

#[test]
fn registration_ping_confirms_room_and_instance() {
    let server = TestServer::start();
    let mut host = WsClient::connect(server.address, "/ws?room=ABCD-EFGH&role=host&name=PC", None).unwrap();
    let joined = host.recv_text();
    assert!(joined.contains(&server.handle.snapshot().instance_id), "joined: {joined}");

    host.send_text("{\"type\":\"ping\"}");
    let pong = host.recv_text();
    assert!(pong.contains("\"type\":\"pong\""), "pong: {pong}");
    assert!(pong.contains("\"registered\":true"), "pong: {pong}");
    assert!(pong.contains(&server.handle.snapshot().instance_id), "pong: {pong}");
    host.close();
}

#[test]
fn server_restart_loses_room_until_host_reregisters_same_code() {
    let first = TestServer::start();
    let address = first.address;
    let first_instance = first.handle.snapshot().instance_id;
    let mut host = WsClient::connect(address, "/ws?room=F5CA-EX83&role=host&name=PC", None).unwrap();
    assert!(host.recv_text().contains(&first_instance));
    drop(host);
    drop(first);

    let mut config = Config::new(IpAddr::V4(Ipv4Addr::LOCALHOST), address.port());
    config.web_dir = std::env::temp_dir();
    let second = TestServer::start_with_config(config);
    assert_ne!(second.handle.snapshot().instance_id, first_instance);

    let mut viewer = WsClient::connect(address, "/ws?room=F5CA-EX83&role=viewer&name=Web", None).unwrap();
    assert_eq!(viewer.recv_text(), "{\"type\":\"error\",\"code\":\"room_not_found\",\"message\":\"room not found\"}");
    assert!(second.handle.snapshot().rooms.is_empty());

    let mut host = WsClient::connect(address, "/ws?room=F5CA-EX83&role=host&name=PC", None).unwrap();
    assert!(host.recv_text().contains(&second.handle.snapshot().instance_id));

    let mut viewer = WsClient::connect(address, "/ws?room=F5CA-EX83&role=viewer&name=Web", None).unwrap();
    assert!(viewer.recv_text().contains("\"type\":\"joined\""));
    assert_eq!(second.handle.snapshot().rooms.len(), 1);
    viewer.close();
    host.close();
}

#[test]
fn status_is_internal_to_the_gui() {
    let server = TestServer::start();
    let response = http_get(server.address, "/status");
    assert!(response.starts_with("HTTP/1.1 404"), "status response: {response}");
    assert_eq!(server.handle.snapshot().address, server.address);
}

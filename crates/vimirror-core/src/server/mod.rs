pub mod ws;

use std::collections::{HashMap, VecDeque};
use std::io::{self, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Shutdown, SocketAddr, TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use ws::{FrameReader, RawFrame, WsError};

pub const DEFAULT_BIND: IpAddr = IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1));
pub const DEFAULT_PORT: u16 = 8788;
pub const MAX_MESSAGE_BYTES: usize = 64 * 1024;
pub const MAX_BINARY_BYTES: usize = 1024 * 1024;
pub const ROOM_TTL: Duration = Duration::from_secs(600);

const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_CONNECTIONS: usize = 128;
const MAX_ROOMS: usize = 64;
const OUTBOUND_QUEUE: usize = 32;
const RATE_LIMIT_MESSAGES: usize = 300;
const RATE_LIMIT_WINDOW: Duration = Duration::from_secs(10);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const WRITER_TICK: Duration = Duration::from_secs(15);
const IDLE_TIMEOUT_MS: u64 = 90_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Config {
    pub bind: IpAddr,
    pub port: u16,
    pub room_ttl: Duration,
    pub max_message_bytes: usize,
    pub max_connections: usize,
    pub max_rooms: usize,
    pub web_dir: PathBuf,
    pub log_path: Option<PathBuf>,
}

impl Config {
    pub fn new(bind: IpAddr, port: u16) -> Self {
        Config {
            bind,
            port,
            room_ttl: ROOM_TTL,
            max_message_bytes: MAX_MESSAGE_BYTES,
            max_connections: MAX_CONNECTIONS,
            max_rooms: MAX_ROOMS,
            web_dir: PathBuf::from("web"),
            log_path: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Host,
    Viewer,
}

impl Role {
    pub fn parse(value: &str) -> Option<Role> {
        match value {
            "host" => Some(Role::Host),
            "viewer" => Some(Role::Viewer),
            _ => None,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Role::Host => "host",
            Role::Viewer => "viewer",
        }
    }

    pub fn other(&self) -> Role {
        match self {
            Role::Host => Role::Viewer,
            Role::Viewer => Role::Host,
        }
    }
}

#[derive(Debug, Clone)]
enum Outbound {
    Text(String),
    Binary(Vec<u8>),
    Pong(Vec<u8>),
    Close(u16),
}

#[derive(Clone)]
struct PeerHandle {
    sender: SyncSender<Outbound>,
    stream: Arc<TcpStream>,
}

struct Peer {
    id: u64,
    name: String,
    handle: PeerHandle,
}

struct Room {
    host: Option<Peer>,
    viewer: Option<Peer>,
    empty_since: Option<Instant>,
}

impl Room {
    fn new() -> Self {
        Room {
            host: None,
            viewer: None,
            empty_since: Some(Instant::now()),
        }
    }

    fn slot(&self, role: Role) -> &Option<Peer> {
        match role {
            Role::Host => &self.host,
            Role::Viewer => &self.viewer,
        }
    }

    fn slot_mut(&mut self, role: Role) -> &mut Option<Peer> {
        match role {
            Role::Host => &mut self.host,
            Role::Viewer => &mut self.viewer,
        }
    }

    fn is_empty(&self) -> bool {
        self.host.is_none() && self.viewer.is_none()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LogEntry {
    pub elapsed_secs: u64,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoomSnapshot {
    pub code: String,
    pub host: Option<String>,
    pub viewer: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerSnapshot {
    pub instance_id: String,
    pub address: SocketAddr,
    pub connections: usize,
    pub rooms: Vec<RoomSnapshot>,
    pub logs: Vec<LogEntry>,
}

struct ServerState {
    instance_id: String,
    config: Config,
    rooms: Mutex<HashMap<String, Room>>,
    logs: Mutex<VecDeque<LogEntry>>,
    created_at: Instant,
    next_id: AtomicU64,
    connections: AtomicUsize,
}

const MAX_LOG_ENTRIES: usize = 200;

fn push_log(state: &ServerState, message: String) {
    if let Some(log_path) = &state.config.log_path {
        crate::session_log::append_line(log_path, "core", &message);
    }

    let mut logs = state.logs.lock().unwrap();
    logs.push_back(LogEntry {
        elapsed_secs: state.created_at.elapsed().as_secs(),
        message,
    });

    while logs.len() > MAX_LOG_ENTRIES {
        logs.pop_front();
    }
}

pub struct Server {
    listener: TcpListener,
    state: Arc<ServerState>,
    shutdown: Arc<AtomicBool>,
}

impl Server {
    pub fn bind(config: Config) -> io::Result<Server> {
        let listener = TcpListener::bind((config.bind, config.port))?;
        let state = Arc::new(ServerState {
            instance_id: new_instance_id(),
            config,
            rooms: Mutex::new(HashMap::new()),
            logs: Mutex::new(VecDeque::new()),
            created_at: Instant::now(),
            next_id: AtomicU64::new(1),
            connections: AtomicUsize::new(0),
        });

        Ok(Server {
            listener,
            state,
            shutdown: Arc::new(AtomicBool::new(false)),
        })
    }

    pub fn local_addr(&self) -> io::Result<SocketAddr> {
        self.listener.local_addr()
    }

    pub fn shutdown_handle(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.shutdown)
    }

    pub fn handle(&self) -> io::Result<ServerHandle> {
        Ok(ServerHandle {
            state: Arc::clone(&self.state),
            shutdown: Arc::clone(&self.shutdown),
            address: self.listener.local_addr()?,
        })
    }

    pub fn run(self) -> io::Result<()> {
        self.listener.set_nonblocking(true)?;
        push_log(&self.state, format!("listening on http://{} (ws://{}/ws)", self.listener.local_addr()?, self.listener.local_addr()?));
        let mut last_sweep = Instant::now();

        loop {
            if self.shutdown.load(Ordering::SeqCst) {
                close_all_peers(&self.state);
                push_log(&self.state, "stopped".to_string());
                return Ok(());
            }

            if last_sweep.elapsed() >= Duration::from_secs(1) {
                sweep_expired_rooms(&mut self.state.rooms.lock().unwrap(), Instant::now(), self.state.config.room_ttl);
                last_sweep = Instant::now();
            }

            match self.listener.accept() {
                Ok((stream, _address)) => {
                    let state = Arc::clone(&self.state);
                    let spawned = std::thread::Builder::new().name("vimirror-connection".to_string()).spawn(move || handle_connection(stream, state));

                    if spawned.is_err() {
                        push_log(&self.state, "could not spawn connection thread".to_string());
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(error) => {
                    push_log(&self.state, format!("accept failed: {error}"));
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
        }
    }
}

#[derive(Clone)]
pub struct ServerHandle {
    state: Arc<ServerState>,
    shutdown: Arc<AtomicBool>,
    address: SocketAddr,
}

impl ServerHandle {
    pub fn address(&self) -> SocketAddr {
        self.address
    }

    pub fn shutdown(&self) {
        self.shutdown.store(true, Ordering::SeqCst);
    }

    pub fn snapshot(&self) -> ServerSnapshot {
        let rooms = self.state.rooms.lock().unwrap();
        let mut room_snapshots: Vec<RoomSnapshot> = rooms
            .iter()
            .map(|(code, room)| RoomSnapshot {
                code: code.clone(),
                host: room.host.as_ref().map(|peer| peer.name.clone()),
                viewer: room.viewer.as_ref().map(|peer| peer.name.clone()),
            })
            .collect();
        room_snapshots.sort_by(|left, right| left.code.cmp(&right.code));
        drop(rooms);

        ServerSnapshot {
            instance_id: self.state.instance_id.clone(),
            address: self.address,
            connections: self.state.connections.load(Ordering::SeqCst),
            rooms: room_snapshots,
            logs: self.state.logs.lock().unwrap().iter().cloned().collect(),
        }
    }
}

fn close_all_peers(state: &ServerState) {
    let rooms = state.rooms.lock().unwrap();

    for room in rooms.values() {
        for peer in [&room.host, &room.viewer].into_iter().flatten() {
            let _ = peer.handle.stream.shutdown(Shutdown::Both);
        }
    }
}

fn sweep_expired_rooms(rooms: &mut HashMap<String, Room>, now: Instant, ttl: Duration) {
    rooms.retain(|_code, room| match room.empty_since {
        Some(empty_since) => now.duration_since(empty_since) < ttl,
        None => true,
    });
}

struct ConnectionGuard {
    state: Arc<ServerState>,
}

impl ConnectionGuard {
    fn new(state: Arc<ServerState>) -> (ConnectionGuard, usize) {
        let count = state.connections.fetch_add(1, Ordering::SeqCst) + 1;
        (ConnectionGuard { state }, count)
    }
}

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        self.state.connections.fetch_sub(1, Ordering::SeqCst);
    }
}

struct Request {
    method: String,
    target: String,
    headers: Vec<(String, String)>,
}

impl Request {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(key, _value)| key.eq_ignore_ascii_case(name)).map(|(_key, value)| value.as_str())
    }

    fn header_has_token(&self, name: &str, token: &str) -> bool {
        match self.header(name) {
            Some(value) => value.split(',').any(|part| part.trim().eq_ignore_ascii_case(token)),
            None => false,
        }
    }
}

fn configure_stream(stream: &TcpStream) -> io::Result<()> {
    stream.set_nonblocking(false)?;
    stream.set_nodelay(true)?;
    stream.set_read_timeout(Some(HANDSHAKE_TIMEOUT))?;
    stream.set_write_timeout(Some(WRITE_TIMEOUT))
}

fn handle_connection(stream: TcpStream, state: Arc<ServerState>) {
    let (_guard, connection_count) = ConnectionGuard::new(Arc::clone(&state));
    let stream = Arc::new(stream);

    if connection_count > state.config.max_connections {
        write_http_error(&stream, 503, "too many connections");
        return;
    }

    if configure_stream(&stream).is_err() {
        return;
    }

    let head = match read_http_head(&stream) {
        Ok(head) => head,
        Err(_) => return,
    };

    let request = match parse_request(&head) {
        Ok(request) => request,
        Err(message) => {
            write_http_error(&stream, 400, message);
            return;
        }
    };

    if request.method != "GET" {
        write_http_error(&stream, 405, "method not allowed");
        return;
    }

    let (path, query) = split_target(&request.target);

    match path {
        "/health" => write_http_response(&stream, 200, &health_message(&state)),
        "/ws" => handle_websocket(&stream, &state, &request, query),
        "/" | "/viewer" => write_redirect(&stream, query),
        "/viewer/" => serve_web_file(&stream, &state.config.web_dir, "index.html"),
        _ => match path.strip_prefix("/viewer/") {
            Some(relative) => serve_web_file(&stream, &state.config.web_dir, relative),
            None => write_http_error(&stream, 404, "not found"),
        },
    }
}

fn read_http_head(stream: &TcpStream) -> io::Result<String> {
    let mut bytes = Vec::with_capacity(1024);
    let mut reader = stream;

    loop {
        if bytes.len() > MAX_HEADER_BYTES {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "headers too large"));
        }

        let mut byte = [0u8; 1];
        let read_count = reader.read(&mut byte)?;

        if read_count == 0 {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "connection closed"));
        }

        bytes.push(byte[0]);

        if bytes.ends_with(b"\r\n\r\n") {
            break;
        }
    }

    String::from_utf8(bytes).map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "headers are not utf-8"))
}

fn parse_request(head: &str) -> Result<Request, &'static str> {
    let mut lines = head.split("\r\n");
    let request_line = lines.next().ok_or("missing request line")?;
    let parts: Vec<&str> = request_line.split(' ').collect();

    if parts.len() != 3 || !parts[2].starts_with("HTTP/") {
        return Err("invalid request line");
    }

    let mut headers = Vec::new();

    for line in lines {
        if line.is_empty() {
            continue;
        }

        let (name, value) = line.split_once(':').ok_or("invalid header")?;
        headers.push((name.trim().to_string(), value.trim().to_string()));
    }

    Ok(Request {
        method: parts[0].to_string(),
        target: parts[1].to_string(),
        headers,
    })
}

fn split_target(target: &str) -> (&str, Option<&str>) {
    match target.split_once('?') {
        Some((path, query)) => (path, Some(query)),
        None => (target, None),
    }
}

fn write_http_response(stream: &TcpStream, status: u16, body: &str) {
    let response = format!(
        "HTTP/1.1 {status} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        status_reason(status),
        body.len()
    );
    let mut writer = stream;
    let _ = writer.write_all(response.as_bytes());
    let _ = writer.flush();
    let _ = stream.shutdown(Shutdown::Write);
}

fn write_redirect(stream: &TcpStream, query: Option<&str>) {
    let location = match query {
        Some(query) => format!("/viewer/?{query}"),
        None => "/viewer/".to_string(),
    };
    let response = format!("HTTP/1.1 308 Permanent Redirect\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    let mut writer = stream;
    let _ = writer.write_all(response.as_bytes());
    let _ = writer.flush();
    let _ = stream.shutdown(Shutdown::Write);
}

fn write_http_error(stream: &TcpStream, status: u16, message: &str) {
    write_http_response(stream, status, &error_message_with_code(message, error_code(message)));
}

fn serve_web_file(stream: &TcpStream, web_dir: &Path, relative: &str) {
    let decoded = match percent_decode(relative) {
        Some(decoded) => decoded,
        None => {
            write_http_error(stream, 400, "invalid path");
            return;
        }
    };
    let relative_path = Path::new(&decoded);
    let safe = relative_path.components().all(|component| matches!(component, Component::Normal(_)));

    if !safe || decoded.is_empty() {
        write_http_error(stream, 404, "not found");
        return;
    }

    let root = match web_dir.canonicalize() {
        Ok(root) => root,
        Err(_) => {
            write_http_error(stream, 404, "web viewer files are not installed beside ViMirror");
            return;
        }
    };
    let file = match root.join(relative_path).canonicalize() {
        Ok(file) if file.starts_with(&root) && file.is_file() => file,
        _ => {
            write_http_error(stream, 404, "not found");
            return;
        }
    };
    let body = match std::fs::read(&file) {
        Ok(body) => body,
        Err(_) => {
            write_http_error(stream, 404, "not found");
            return;
        }
    };
    let header = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        content_type(&file),
        body.len()
    );
    let mut writer = stream;
    let _ = writer.write_all(header.as_bytes());
    let _ = writer.write_all(&body);
    let _ = writer.flush();
    let _ = stream.shutdown(Shutdown::Write);
}

fn content_type(path: &Path) -> &'static str {
    match path.extension().and_then(|extension| extension.to_str()) {
        Some("html") => "text/html; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("js") => "text/javascript; charset=utf-8",
        Some("wasm") => "application/wasm",
        Some("png") => "image/png",
        Some("svg") => "image/svg+xml",
        Some("json") => "application/json",
        _ => "application/octet-stream",
    }
}

fn status_reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        503 => "Service Unavailable",
        _ => "Error",
    }
}

fn origin_allowed(origin: Option<&str>, host: Option<&str>) -> bool {
    match origin {
        None => true,
        Some(value) => {
            if let Some(rest) = value.strip_prefix("chrome-extension://") {
                return !rest.is_empty() && !rest.contains(char::is_whitespace);
            }

            let authority = value.strip_prefix("http://").or_else(|| value.strip_prefix("https://"));

            match (authority, host) {
                (Some(authority), Some(host)) => !authority.contains('/') && authority.eq_ignore_ascii_case(host),
                _ => false,
            }
        }
    }
}

fn handle_websocket(stream: &Arc<TcpStream>, state: &Arc<ServerState>, request: &Request, query: Option<&str>) {
    if !origin_allowed(request.header("Origin"), request.header("Host")) {
        write_http_error(stream, 403, "origin not allowed");
        return;
    }

    if !request.header_has_token("Upgrade", "websocket") || !request.header_has_token("Connection", "upgrade") {
        write_http_error(stream, 400, "websocket upgrade required");
        return;
    }

    if request.header("Sec-WebSocket-Version") != Some("13") {
        write_http_error(stream, 400, "websocket version 13 required");
        return;
    }

    let client_key = match request.header("Sec-WebSocket-Key") {
        Some(key) if !key.is_empty() => key.to_string(),
        _ => {
            write_http_error(stream, 400, "missing websocket key");
            return;
        }
    };

    let join = match parse_join_query(query) {
        Ok(join) => join,
        Err(message) => {
            write_http_error(stream, 400, message);
            return;
        }
    };

    let response = format!(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n",
        ws::accept_key(&client_key)
    );
    let mut writer = &**stream;

    if writer.write_all(response.as_bytes()).is_err() || writer.flush().is_err() {
        return;
    }

    if stream.set_read_timeout(None).is_err() {
        return;
    }

    run_peer_session(stream, state, join);
}

struct JoinRequest {
    room: String,
    role: Role,
    name: String,
}

fn parse_join_query(query: Option<&str>) -> Result<JoinRequest, &'static str> {
    let query = query.ok_or("missing query")?;
    let mut room: Option<String> = None;
    let mut role: Option<String> = None;
    let mut name: Option<String> = None;

    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }

        let (key, value) = pair.split_once('=').ok_or("invalid query")?;
        let value = percent_decode(value).ok_or("invalid query encoding")?;

        match key {
            "room" => set_once(&mut room, value)?,
            "role" => set_once(&mut role, value)?,
            "name" => set_once(&mut name, value)?,
            _ => return Err("unknown query parameter"),
        }
    }

    let room = room.ok_or("missing room")?;
    let role_value = role.ok_or("missing role")?;
    let name = name.ok_or("missing name")?;
    let role = Role::parse(&role_value).ok_or("invalid role")?;

    if !valid_room_code(&room) {
        return Err("invalid room");
    }

    if !valid_name(&name) {
        return Err("invalid name");
    }

    Ok(JoinRequest { room, role, name })
}

fn set_once(slot: &mut Option<String>, value: String) -> Result<(), &'static str> {
    if slot.is_some() {
        return Err("duplicate query parameter");
    }

    *slot = Some(value);
    Ok(())
}

fn valid_room_code(room: &str) -> bool {
    room.len() >= 4 && room.len() <= 64 && room.chars().all(|character| character.is_ascii_alphanumeric() || character == '-')
}

fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.chars().count() <= 64 && !name.chars().any(char::is_control)
}

fn percent_decode(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;

    while index < bytes.len() {
        match bytes[index] {
            b'%' => {
                if index + 2 >= bytes.len() {
                    return None;
                }

                let high = hex_value(bytes[index + 1])?;
                let low = hex_value(bytes[index + 2])?;
                decoded.push((high << 4) | low);
                index += 3;
            }
            b'+' => {
                decoded.push(b' ');
                index += 1;
            }
            byte => {
                decoded.push(byte);
                index += 1;
            }
        }
    }

    String::from_utf8(decoded).ok()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

enum JoinOutcome {
    Joined { id: u64, receiver: Receiver<Outbound>, sender: SyncSender<Outbound> },
    Refused(&'static str),
}

fn join_room(state: &ServerState, stream: &Arc<TcpStream>, join: &JoinRequest) -> JoinOutcome {
    let mut rooms = state.rooms.lock().unwrap();
    sweep_expired_rooms(&mut rooms, Instant::now(), state.config.room_ttl);

    if join.role == Role::Viewer && !rooms.get(&join.room).is_some_and(|room| room.host.is_some()) {
        return JoinOutcome::Refused("room not found");
    }

    if !rooms.contains_key(&join.room) && rooms.len() >= state.config.max_rooms {
        return JoinOutcome::Refused("too many rooms");
    }

    let room = rooms.entry(join.room.clone()).or_insert_with(Room::new);

    if room.slot(join.role).is_some() {
        return JoinOutcome::Refused("room is full");
    }

    let (sender, receiver) = sync_channel(OUTBOUND_QUEUE);
    let id = state.next_id.fetch_add(1, Ordering::SeqCst);
    let handle = PeerHandle {
        sender: sender.clone(),
        stream: Arc::clone(stream),
    };
    let existing = room.slot(join.role.other()).as_ref().map(|peer| (peer.name.clone(), peer.handle.clone()));

    *room.slot_mut(join.role) = Some(Peer {
        id,
        name: join.name.clone(),
        handle: handle.clone(),
    });
    room.empty_since = None;

    send_outbound(&handle, Outbound::Text(joined_message(join.role, &join.room, &state.instance_id)));

    if let Some((existing_name, existing_handle)) = existing {
        send_outbound(&handle, Outbound::Text(peer_joined_message(join.role.other(), &existing_name)));
        send_outbound(&existing_handle, Outbound::Text(peer_joined_message(join.role, &join.name)));
    }

    JoinOutcome::Joined { id, receiver, sender }
}

fn leave_room(state: &ServerState, room_code: &str, role: Role, id: u64) {
    let mut rooms = state.rooms.lock().unwrap();
    let owns_slot = match rooms.get(room_code).and_then(|room| room.slot(role).as_ref()) {
        Some(peer) => peer.id == id,
        None => false,
    };

    if !owns_slot {
        return;
    }

    if role == Role::Host {
        let room = rooms.remove(room_code).unwrap();

        if let Some(viewer) = room.viewer {
            send_outbound(&viewer.handle, Outbound::Text(room_closed_message(room_code)));
            send_outbound(&viewer.handle, Outbound::Close(1000));
        }

        return;
    }

    let room = rooms.get_mut(room_code).unwrap();
    *room.slot_mut(role) = None;

    if let Some(peer) = room.slot(role.other()) {
        let handle = peer.handle.clone();
        send_outbound(&handle, Outbound::Text(peer_left_message(role)));
    }

    if room.is_empty() {
        rooms.remove(room_code);
    }
}

fn other_peer_handle(state: &ServerState, room_code: &str, role: Role) -> Option<PeerHandle> {
    let rooms = state.rooms.lock().unwrap();
    let room = rooms.get(room_code)?;
    room.slot(role.other()).as_ref().map(|peer| peer.handle.clone())
}

fn send_outbound(handle: &PeerHandle, outbound: Outbound) {
    match handle.sender.try_send(outbound) {
        Ok(()) => {}
        Err(TrySendError::Full(_)) => {
            let _ = handle.stream.shutdown(Shutdown::Both);
        }
        Err(TrySendError::Disconnected(_)) => {}
    }
}

fn run_peer_session(stream: &Arc<TcpStream>, state: &Arc<ServerState>, join: JoinRequest) {
    let (id, receiver, sender) = match join_room(state, stream, &join) {
        JoinOutcome::Joined { id, receiver, sender } => (id, receiver, sender),
        JoinOutcome::Refused(message) => {
            push_log(state, format!("{} {} refused in room {}: {message}", join.role.as_str(), join.name, join.room));
            let mut writer = &**stream;
            let _ = ws::write_frame(&mut writer, ws::OPCODE_TEXT, error_message_with_code(message, error_code(message)).as_bytes());
            let _ = ws::write_frame(&mut writer, ws::OPCODE_CLOSE, &1008u16.to_be_bytes());
            return;
        }
    };

    push_log(state, format!("{} {} joined room {}", join.role.as_str(), join.name, join.room));
    let activity = Arc::new(AtomicU64::new(now_millis()));
    let writer_stream = Arc::clone(stream);
    let writer_activity = Arc::clone(&activity);
    let writer_thread = std::thread::Builder::new()
        .name("vimirror-writer".to_string())
        .spawn(move || run_writer(receiver, writer_stream, writer_activity));

    let writer_thread = match writer_thread {
        Ok(thread) => thread,
        Err(_) => {
            leave_room(state, &join.room, join.role, id);
            return;
        }
    };

    let read_stream = match stream.try_clone() {
        Ok(read_stream) => read_stream,
        Err(_) => {
            leave_room(state, &join.room, join.role, id);
            drop(sender);
            let _ = writer_thread.join();
            return;
        }
    };

    let self_handle = PeerHandle {
        sender: sender.clone(),
        stream: Arc::clone(stream),
    };
    let leave_reason = read_peer_frames(read_stream, state, &join, id, &self_handle, &activity);
    leave_room(state, &join.room, join.role, id);
    push_log(state, format!("{} {} left room {} ({leave_reason})", join.role.as_str(), join.name, join.room));
    drop(sender);
    let _ = writer_thread.join();
}

fn run_writer(receiver: Receiver<Outbound>, stream: Arc<TcpStream>, activity: Arc<AtomicU64>) {
    loop {
        match receiver.recv_timeout(WRITER_TICK) {
            Ok(Outbound::Text(text)) => {
                if write_to_stream(&stream, ws::OPCODE_TEXT, text.as_bytes()).is_err() {
                    break;
                }
            }
            Ok(Outbound::Binary(payload)) => {
                if write_to_stream(&stream, ws::OPCODE_BINARY, &payload).is_err() {
                    break;
                }
            }
            Ok(Outbound::Pong(payload)) => {
                if write_to_stream(&stream, ws::OPCODE_PONG, &payload).is_err() {
                    break;
                }
            }
            Ok(Outbound::Close(code)) => {
                if write_to_stream(&stream, ws::OPCODE_CLOSE, &code.to_be_bytes()).is_err() {
                    break;
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                if now_millis().saturating_sub(activity.load(Ordering::SeqCst)) > IDLE_TIMEOUT_MS {
                    break;
                }

                if write_to_stream(&stream, ws::OPCODE_PING, &[]).is_err() {
                    break;
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }

    let _ = stream.shutdown(Shutdown::Both);
}

fn write_to_stream(stream: &TcpStream, opcode: u8, payload: &[u8]) -> io::Result<()> {
    let mut writer = stream;
    ws::write_frame(&mut writer, opcode, payload)
}

struct RateLimiter {
    events: VecDeque<Instant>,
    limit: usize,
    window: Duration,
}

impl RateLimiter {
    fn new(limit: usize, window: Duration) -> Self {
        RateLimiter {
            events: VecDeque::new(),
            limit,
            window,
        }
    }

    fn allow(&mut self, now: Instant) -> bool {
        while let Some(oldest) = self.events.front() {
            if now.duration_since(*oldest) < self.window {
                break;
            }

            self.events.pop_front();
        }

        if self.events.len() >= self.limit {
            return false;
        }

        self.events.push_back(now);
        true
    }
}

fn read_peer_frames(stream: TcpStream, state: &ServerState, join: &JoinRequest, id: u64, self_handle: &PeerHandle, activity: &AtomicU64) -> String {
    let mut reader = FrameReader::new(stream);
    let mut assembly: Option<(u8, Vec<u8>)> = None;
    let mut rate_limiter = RateLimiter::new(RATE_LIMIT_MESSAGES, RATE_LIMIT_WINDOW);

    loop {
        let frame = match reader.read_frame(MAX_BINARY_BYTES) {
            Ok(frame) => frame,
            Err(WsError::TooLarge) => {
                send_outbound(self_handle, Outbound::Text(error_message_with_code("message too large", "message_too_large")));
                send_outbound(self_handle, Outbound::Close(1009));
                return "frame too large".to_string();
            }
            Err(WsError::Protocol(message)) => {
                send_outbound(self_handle, Outbound::Close(1002));
                return format!("protocol error: {message}");
            }
            Err(WsError::Eof) => return "connection closed".to_string(),
            Err(WsError::Io(error)) => return format!("read failed: {error}"),
        };

        activity.store(now_millis(), Ordering::SeqCst);

        if !rate_limiter.allow(Instant::now()) {
            send_outbound(self_handle, Outbound::Text(error_message_with_code("rate limit exceeded", "rate_limit_exceeded")));
            send_outbound(self_handle, Outbound::Close(1008));
            return "rate limit exceeded".to_string();
        }

        if let Some(reason) = handle_frame(frame, state, join, id, self_handle, &mut assembly) {
            return reason;
        }
    }
}

fn handle_frame(frame: RawFrame, state: &ServerState, join: &JoinRequest, id: u64, self_handle: &PeerHandle, assembly: &mut Option<(u8, Vec<u8>)>) -> Option<String> {
    match frame.opcode {
        ws::OPCODE_PING => {
            send_outbound(self_handle, Outbound::Pong(frame.payload));
            None
        }
        ws::OPCODE_PONG => None,
        ws::OPCODE_CLOSE => {
            let code = close_frame_code(&frame.payload);
            send_outbound(self_handle, Outbound::Close(1000));
            Some(format!("close frame {code}"))
        }
        ws::OPCODE_TEXT | ws::OPCODE_BINARY => {
            if assembly.is_some() {
                send_outbound(self_handle, Outbound::Close(1002));
                return Some("new message during fragmented message".to_string());
            }

            if frame.fin {
                handle_message(frame.opcode, frame.payload, state, join, id, self_handle)
            } else {
                *assembly = Some((frame.opcode, frame.payload));
                None
            }
        }
        ws::OPCODE_CONTINUATION => {
            let (opcode, mut payload) = match assembly.take() {
                Some(assembly) => assembly,
                None => {
                    send_outbound(self_handle, Outbound::Close(1002));
                    return Some("continuation without a fragmented message".to_string());
                }
            };

            payload.extend_from_slice(&frame.payload);

            if payload.len() > MAX_BINARY_BYTES {
                send_outbound(self_handle, Outbound::Text(error_message_with_code("message too large", "message_too_large")));
                send_outbound(self_handle, Outbound::Close(1009));
                return Some("message too large".to_string());
            }

            if frame.fin {
                handle_message(opcode, payload, state, join, id, self_handle)
            } else {
                *assembly = Some((opcode, payload));
                None
            }
        }
        _ => {
            send_outbound(self_handle, Outbound::Close(1002));
            Some("unknown opcode".to_string())
        }
    }
}

fn close_frame_code(payload: &[u8]) -> u16 {
    match payload {
        [high, low, ..] => u16::from_be_bytes([*high, *low]),
        _ => 1005,
    }
}

fn handle_message(opcode: u8, payload: Vec<u8>, state: &ServerState, join: &JoinRequest, id: u64, self_handle: &PeerHandle) -> Option<String> {
    if opcode == ws::OPCODE_BINARY {
        match other_peer_handle(state, &join.room, join.role) {
            Some(peer_handle) => send_outbound(&peer_handle, Outbound::Binary(payload)),
            None => send_outbound(self_handle, Outbound::Text(error_message_with_code("peer is not connected", "peer_not_connected"))),
        }

        return None;
    }

    if payload.len() > state.config.max_message_bytes {
        send_outbound(self_handle, Outbound::Text(error_message_with_code("message too large", "message_too_large")));
        send_outbound(self_handle, Outbound::Close(1009));
        return Some("message too large".to_string());
    }

    let text = match String::from_utf8(payload) {
        Ok(text) => text,
        Err(_) => {
            send_outbound(self_handle, Outbound::Close(1007));
            return Some("message is not utf-8".to_string());
        }
    };

    if is_ping_message(&text) {
        if registration_is_current(state, join, id) {
            send_outbound(self_handle, Outbound::Text(pong_message(join, &state.instance_id)));
            return None;
        }

        send_outbound(self_handle, Outbound::Text(error_message_with_code("registration lost", "registration_lost")));
        send_outbound(self_handle, Outbound::Close(1008));
        return Some("registration lost".to_string());
    }

    match other_peer_handle(state, &join.room, join.role) {
        Some(peer_handle) => send_outbound(&peer_handle, Outbound::Text(text)),
        None => send_outbound(self_handle, Outbound::Text(error_message_with_code("peer is not connected", "peer_not_connected"))),
    }

    None
}

fn registration_is_current(state: &ServerState, join: &JoinRequest, id: u64) -> bool {
    let rooms = state.rooms.lock().unwrap();
    rooms.get(&join.room).and_then(|room| room.slot(join.role).as_ref()).is_some_and(|peer| peer.id == id)
}

fn is_ping_message(text: &str) -> bool {
    let compact: String = text.chars().filter(|character| !character.is_whitespace()).collect();
    compact == "{\"type\":\"ping\"}" || (compact.starts_with("{\"type\":\"ping\",") && compact.ends_with('}'))
}

fn now_millis() -> u64 {
    match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(duration) => duration.as_millis() as u64,
        Err(_) => 0,
    }
}

pub fn json_escape(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());

    for character in value.chars() {
        match character {
            '"' => escaped.push_str("\\\""),
            '\\' => escaped.push_str("\\\\"),
            '\n' => escaped.push_str("\\n"),
            '\r' => escaped.push_str("\\r"),
            '\t' => escaped.push_str("\\t"),
            character if (character as u32) < 0x20 => {
                escaped.push_str(&format!("\\u{:04x}", character as u32));
            }
            character => escaped.push(character),
        }
    }

    escaped
}

fn new_instance_id() -> String {
    static NEXT_INSTANCE: AtomicU64 = AtomicU64::new(1);
    let sequence = NEXT_INSTANCE.fetch_add(1, Ordering::SeqCst);
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|duration| duration.as_nanos()).unwrap_or(0);
    format!("{:x}-{}-{:x}", nanos, std::process::id(), sequence)
}

fn health_message(state: &ServerState) -> String {
    let rooms = state.rooms.lock().unwrap().len();
    format!(
        "{{\"status\":\"ok\",\"service\":\"vimirror\",\"version\":\"0.1.0\",\"instance\":\"{}\",\"rooms\":{},\"connections\":{}}}",
        json_escape(&state.instance_id),
        rooms,
        state.connections.load(Ordering::SeqCst)
    )
}

fn joined_message(role: Role, room: &str, instance_id: &str) -> String {
    format!(
        "{{\"type\":\"joined\",\"role\":\"{}\",\"room\":\"{}\",\"instance\":\"{}\"}}",
        role.as_str(),
        json_escape(room),
        json_escape(instance_id)
    )
}

fn pong_message(join: &JoinRequest, instance_id: &str) -> String {
    format!(
        "{{\"type\":\"pong\",\"role\":\"{}\",\"room\":\"{}\",\"instance\":\"{}\",\"registered\":true}}",
        join.role.as_str(),
        json_escape(&join.room),
        json_escape(instance_id)
    )
}

fn peer_joined_message(role: Role, name: &str) -> String {
    format!("{{\"type\":\"peer-joined\",\"role\":\"{}\",\"name\":\"{}\"}}", role.as_str(), json_escape(name))
}

fn peer_left_message(role: Role) -> String {
    format!("{{\"type\":\"peer-left\",\"role\":\"{}\"}}", role.as_str())
}

fn room_closed_message(room: &str) -> String {
    format!("{{\"type\":\"room-closed\",\"room\":\"{}\"}}", json_escape(room))
}

fn error_message_with_code(message: &str, code: &str) -> String {
    format!("{{\"type\":\"error\",\"code\":\"{}\",\"message\":\"{}\"}}", json_escape(code), json_escape(message))
}

fn error_code(message: &str) -> &'static str {
    match message {
        "room not found" => "room_not_found",
        "room is full" => "room_full",
        "registration lost" => "registration_lost",
        "peer is not connected" => "peer_not_connected",
        "message too large" => "message_too_large",
        "rate limit exceeded" => "rate_limit_exceeded",
        "too many rooms" => "too_many_rooms",
        _ => "server_error",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origin_rules_allow_extension_and_no_origin_only() {
        assert!(origin_allowed(None, Some("127.0.0.1:8788")));
        assert!(origin_allowed(Some("chrome-extension://abcdefghijklmnopabcdefghijklmnop"), Some("127.0.0.1:8788")));
        assert!(origin_allowed(Some("http://127.0.0.1:8788"), Some("127.0.0.1:8788")));
        assert!(origin_allowed(Some("https://mirror.example.com"), Some("mirror.example.com")));
        assert!(!origin_allowed(Some("https://example.com"), Some("127.0.0.1:8788")));
        assert!(!origin_allowed(Some("chrome-extension://"), Some("127.0.0.1:8788")));
        assert!(!origin_allowed(Some("http://127.0.0.1:8788"), None));
    }

    #[test]
    fn parses_join_query_with_percent_decoding() {
        let join = parse_join_query(Some("room=ABCD-EFGH&role=viewer&name=My%20Laptop")).unwrap();
        assert_eq!(join.room, "ABCD-EFGH");
        assert_eq!(join.role, Role::Viewer);
        assert_eq!(join.name, "My Laptop");
        assert!(parse_join_query(Some("room=ABCD-EFGH&role=admin&name=PC")).is_err());
        assert!(parse_join_query(Some("room=ABCD-EFGH&role=host")).is_err());
        assert!(parse_join_query(Some("room=bad%20room&role=host&name=PC")).is_err());
        assert!(parse_join_query(None).is_err());
    }

    #[test]
    fn json_messages_escape_names() {
        assert_eq!(peer_joined_message(Role::Viewer, "a\"b\\c"), "{\"type\":\"peer-joined\",\"role\":\"viewer\",\"name\":\"a\\\"b\\\\c\"}");
        assert_eq!(
            joined_message(Role::Host, "ABCD-EFGH", "instance-1"),
            "{\"type\":\"joined\",\"role\":\"host\",\"room\":\"ABCD-EFGH\",\"instance\":\"instance-1\"}"
        );
        assert_eq!(peer_left_message(Role::Host), "{\"type\":\"peer-left\",\"role\":\"host\"}");
        let full = error_message_with_code("room is full", error_code("room is full"));
        assert_eq!(full, "{\"type\":\"error\",\"code\":\"room_full\",\"message\":\"room is full\"}");
    }

    #[test]
    fn expired_empty_rooms_are_swept() {
        let mut rooms = HashMap::new();
        let mut stale = Room::new();
        stale.empty_since = Some(Instant::now() - Duration::from_secs(601));
        rooms.insert("STALE-ROOM".to_string(), stale);
        rooms.insert("FRESH-ROOM".to_string(), Room::new());
        sweep_expired_rooms(&mut rooms, Instant::now(), ROOM_TTL);
        assert!(!rooms.contains_key("STALE-ROOM"));
        assert!(rooms.contains_key("FRESH-ROOM"));
    }

    #[test]
    fn server_logs_append_to_the_session_log_file() {
        let dir = std::env::temp_dir().join(format!("vimirror-server-log-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let log_path = dir.join("vimirror.log");
        std::fs::write(&log_path, "manager header\n").unwrap();
        let mut config = Config::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);
        config.log_path = Some(log_path.clone());
        let server = Server::bind(config).unwrap();

        push_log(&server.state, "host PC joined room ABCD-EFGH".to_string());

        let text = std::fs::read_to_string(&log_path).unwrap();
        assert!(text.starts_with("manager header\n"), "log text: {text}");
        assert!(text.contains("[core] host PC joined room ABCD-EFGH"), "log text: {text}");
        assert_eq!(server.state.logs.lock().unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rate_limiter_blocks_bursts() {
        let mut limiter = RateLimiter::new(2, Duration::from_secs(10));
        let now = Instant::now();
        assert!(limiter.allow(now));
        assert!(limiter.allow(now));
        assert!(!limiter.allow(now));
        assert!(limiter.allow(now + Duration::from_secs(11)));
    }
}

"""Zero-dependency RFC 6455 WebSocket & SSE bridge for RWS /subscription live push."""

from __future__ import annotations

import base64
import hashlib
import json
import select
import socket
import struct
import time

from backend.rws_client import form_post
from backend.state import get_session
from backend.vc_service import get_vc, is_virtual_ip

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

DEFAULT_RESOURCES = [
    "/rw/panel/opmode",
    "/rw/panel/ctrlstate",
    "/rw/panel/speedratio",
    "/rw/rapid/execution",
    "/rw/rapid/tasks/T_ROB1/pcp",
    "/rw/motionsystem/mechunits/ROB_1/jointtarget",
    "/rw/iosystem/signals",
    "/rw/elog/0",
    "/rw/tpwrite",
]


def ws_accept_key(client_key: str) -> str:
    digest = hashlib.sha1((client_key.strip() + WS_GUID).encode("ascii")).digest()
    return base64.b64encode(digest).decode("ascii")


def ws_encode_frame(payload: bytes, opcode: int = 0x1) -> bytes:
    n = len(payload)
    header = bytearray([0x80 | (opcode & 0x0F)])
    if n < 126:
        header.append(n)
    elif n < 65536:
        header.append(126)
        header.extend(struct.pack("!H", n))
    else:
        header.append(127)
        header.extend(struct.pack("!Q", n))
    return bytes(header) + payload


def ws_send_text(sock: socket.socket, text: str) -> None:
    sock.sendall(ws_encode_frame(text.encode("utf-8"), 0x1))


def ws_poll_client(sock: socket.socket) -> bool:
    """Check non-blockingly for client ping/close frames. Returns False if closed."""
    try:
        r, _, _ = select.select([sock], [], [], 0.0)
    except Exception:
        return False
    if not r:
        return True
    try:
        head = sock.recv(2)
        if len(head) < 2:
            return False
        opcode = head[0] & 0x0F
        masked = (head[1] & 0x80) != 0
        length = head[1] & 0x7F
        if length == 126:
            length = struct.unpack("!H", sock.recv(2))[0]
        elif length == 127:
            length = struct.unpack("!Q", sock.recv(8))[0]
        mask = sock.recv(4) if masked else b""
        payload = sock.recv(length) if length else b""
        if masked and payload:
            payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        if opcode == 0x8:  # Close
            try:
                sock.sendall(ws_encode_frame(b"", 0x8))
            except Exception:
                pass
            return False
        if opcode == 0x9:  # Ping -> Pong
            sock.sendall(ws_encode_frame(payload, 0xA))
        return True
    except Exception:
        return False


def create_rws_subscription(session_id: str, resources: list[str] | None = None) -> dict:
    """Send an authentic RWS `POST /subscription` to either Virtual IRC5 or physical IRC5."""
    res_list = resources or DEFAULT_RESOURCES
    pairs = []
    for idx, uri in enumerate(res_list, start=1):
        pairs.append(("resources", str(idx)))
        pairs.append((str(idx), uri))
        pairs.append((f"{idx}-p", "1"))
    resp, _ = form_post("/subscription", session_id, pairs)
    if resp.status_code >= 400:
        return {"ok": False, "status": resp.status_code, "error": resp.text[:200]}
    return {
        "ok": True,
        "status": resp.status_code,
        "location": resp.headers.get("Location"),
        "group": resp.headers.get("X-RWS-Sub-Group"),
    }


def serve_ws_subscription(environ: dict, session_id: str) -> bool:
    """Upgrade Werkzeug socket to RFC 6455 WebSocket and stream RWS /subscription events."""
    sock: socket.socket | None = environ.get("werkzeug.socket")
    ws_key = environ.get("HTTP_SEC_WEBSOCKET_KEY")
    if sock is None or not ws_key:
        return False

    sess = get_session(session_id)
    ip = sess.get("ip")
    if not ip:
        return False

    handshake = (
        "HTTP/1.1 101 Switching Protocols\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        f"Sec-WebSocket-Accept: {ws_accept_key(ws_key)}\r\n"
        "\r\n"
    )
    sock.sendall(handshake.encode("ascii"))

    if is_virtual_ip(ip):
        _stream_virtual_ws(sock, ip)
    else:
        _stream_polling_ws(sock, session_id)
    try:
        sock.shutdown(socket.SHUT_RDWR)
    except Exception:
        pass
    return True


def _stream_virtual_ws(sock: socket.socket, ip: str) -> None:
    vc = get_vc(ip=ip)
    gid = vc.subscribe(DEFAULT_RESOURCES)
    try:
        ws_send_text(sock, json.dumps({"type": "telemetry", "data": json.loads(vc.live_telemetry())}))
        last_ping = time.monotonic()
        while ws_poll_client(sock):
            ev_json = vc.poll_event(gid, 400)
            if ev_json:
                ws_send_text(sock, ev_json)
            elif time.monotonic() - last_ping > 15.0:
                sock.sendall(ws_encode_frame(b"hb", 0x9))
                last_ping = time.monotonic()
    except Exception:
        pass
    finally:
        try:
            vc.unsubscribe(gid)
        except Exception:
            pass


def _stream_polling_ws(sock: socket.socket, session_id: str) -> None:
    """Fallback live WS relay for physical IRC5 controllers without raw WS passthrough."""
    from backend.rws_ops import robot_state
    try:
        while ws_poll_client(sock):
            st = robot_state(session_id)
            ws_send_text(sock, json.dumps({"type": "state", "data": st}))
            time.sleep(0.5 if st.get("execution") == "running" else 2.5)
    except Exception:
        pass


def sse_event_generator(session_id: str):
    """Server-Sent Events generator backed by RWS /subscription (fallback if WS unavailable)."""
    sess = get_session(session_id)
    ip = sess.get("ip")
    if not ip:
        yield "event: error\ndata: {\"error\":\"not connected\"}\n\n"
        return
    if is_virtual_ip(ip):
        vc = get_vc(ip=ip)
        gid = vc.subscribe(DEFAULT_RESOURCES)
        try:
            yield f"data: {json.dumps({'type': 'telemetry', 'data': json.loads(vc.live_telemetry())})}\n\n"
            while True:
                ev_json = vc.poll_event(gid, 1000)
                if ev_json:
                    yield f"data: {ev_json}\n\n"
                else:
                    yield ": keepalive\n\n"
        finally:
            try:
                vc.unsubscribe(gid)
            except Exception:
                pass
    else:
        from backend.rws_ops import robot_state
        while True:
            st = robot_state(session_id)
            yield f"data: {json.dumps({'type': 'state', 'data': st})}\n\n"
            time.sleep(0.5 if st.get("execution") == "running" else 2.5)

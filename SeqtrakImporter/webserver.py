"""A tiny local web server polled from Live's main thread.

Live only lets Python run during its callbacks, so a server thread would stall
anyway. Polling keeps everything on one thread, with no locking.
"""

import json
import socket
import time

_MAX_REQUEST = 64 * 1024
_MAX_AGE = 10.0


class _Connection:
    def __init__(self, sock):
        self.sock = sock
        self.opened = time.monotonic()
        self.incoming = b""
        self.outgoing = None


class WebServer:
    """`handle(method, path, body)` returns (status, content type, bytes)."""

    def __init__(self, port, handle):
        self._handle = handle
        self._connections = []
        self._listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self._listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        try:
            self._listener.bind(("127.0.0.1", port))
        except OSError:
            self._listener.close()
            raise
        self._listener.listen(16)
        self._listener.setblocking(False)
        self.port = self._listener.getsockname()[1]
        self._hosts = {"127.0.0.1:%d" % self.port, "localhost:%d" % self.port}

    def close(self):
        for connection in self._connections:
            connection.sock.close()
        self._connections = []
        self._listener.close()

    def poll(self):
        while True:
            try:
                sock, _ = self._listener.accept()
            except OSError:
                break
            sock.setblocking(False)
            self._connections.append(_Connection(sock))
        self._connections = [c for c in self._connections if self._service(c)]

    def _service(self, connection):
        """Move one connection along. Returns False once it is finished."""
        try:
            if connection.outgoing is None:
                self._read(connection)
            if connection.outgoing is not None:
                while connection.outgoing:
                    sent = connection.sock.send(connection.outgoing)
                    connection.outgoing = connection.outgoing[sent:]
                connection.sock.close()
                return False
        except BlockingIOError:
            pass
        except OSError:
            connection.sock.close()
            return False
        if time.monotonic() - connection.opened > _MAX_AGE:
            connection.sock.close()
            return False
        return True

    def _read(self, connection):
        while connection.outgoing is None:
            chunk = connection.sock.recv(16384)
            if not chunk:
                raise ConnectionError("closed early")
            connection.incoming += chunk
            if len(connection.incoming) > _MAX_REQUEST:
                connection.outgoing = _response(413, "text/plain", b"Too large")
                return
            head, separator, body = connection.incoming.partition(b"\r\n\r\n")
            if not separator:
                continue
            lines = head.decode("latin-1").split("\r\n")
            headers = {}
            for line in lines[1:]:
                name, _, value = line.partition(":")
                headers[name.strip().lower()] = value.strip()
            length = headers.get("content-length", "0")
            if not length.isdigit():
                connection.outgoing = _response(400, "text/plain", b"Bad request")
            elif len(body) >= int(length):
                connection.outgoing = _response(*self._answer(lines[0], headers, body))

    def _answer(self, request_line, headers, body):
        # Other web pages must not be able to reach this server through the browser.
        origin = headers.get("origin")
        if headers.get("host") not in self._hosts or (
            origin is not None and origin.partition("://")[2] not in self._hosts
        ):
            return 403, "text/plain", b"Forbidden"
        parts = request_line.split(" ")
        if len(parts) != 3:
            return 400, "text/plain", b"Bad request"
        method, path = parts[0], parts[1].partition("?")[0]
        data = {}
        if method == "POST":
            if headers.get("content-type", "").partition(";")[0] != "application/json":
                return 415, "text/plain", b"JSON only"
            try:
                data = json.loads(body or b"{}")
            except ValueError:
                data = None
            if not isinstance(data, dict):
                return 400, "text/plain", b"Bad JSON"
        return self._handle(method, path, data)


_REASONS = {200: "OK", 400: "Bad Request", 403: "Forbidden", 404: "Not Found",
            409: "Conflict", 413: "Too Large", 415: "Unsupported"}


def _response(status, content_type, body):
    head = (
        "HTTP/1.1 %d %s\r\nContent-Type: %s; charset=utf-8\r\nContent-Length: %d\r\n"
        "Cache-Control: no-store\r\nX-Frame-Options: DENY\r\nConnection: close\r\n\r\n"
    ) % (status, _REASONS.get(status, "Error"), content_type, len(body))
    return head.encode("latin-1") + body

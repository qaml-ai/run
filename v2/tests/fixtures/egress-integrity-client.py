"""A slow, pipelining HTTP/1.1 client that checks every byte it receives (tests/camelfs-outbound-container.test.ts).

    python3 egress-integrity-client.py <scheme> <host> <files> <depth> <rcvbuf> <delay_ms> <seed>

Fetches `files` bodies of /blob/<seed>/<n>/<size> (sizes vary from 64 KiB to 3 MiB), `depth` requests pipelined per
connection, reading through a small receive buffer with a pause between reads, as apt does. The origin's body is a
run of 8-byte big-endian words, each (tag << 40) | its own offset, so a wrong byte says where it came from: a region
whose words carry a later offset of the same body was delivered out of order. Prints one RESULT line per body and a
SUMMARY line; the exit code is the number of bad bodies.
"""
import socket
import ssl
import struct
import sys
import time

scheme, host = sys.argv[1], sys.argv[2]
files, depth, rcvbuf, delay_ms, seed = (int(a) for a in sys.argv[3:8])
port = 443 if scheme == "https" else 80


def size_of(n):
    # Deterministic spread of sizes from 64 KiB to ~3 MiB, odd ones not word-aligned.
    return 65536 + ((n * 2654435761 + seed * 40503) % (3 << 20)) + (n % 3)


def tag_of(n):
    return (seed << 12) | n


def expected(n):
    size = size_of(n)
    base = tag_of(n) << 40
    words = (size + 7) // 8
    return b"".join(struct.pack(">Q", base | (i * 8)) for i in range(words))[:size]


def describe(n, got, want):
    if len(got) != len(want):
        return "size %d want %d" % (len(got), len(want))
    first = next(i for i in range(len(want)) if got[i] != want[i])
    last = next(i for i in range(len(want) - 1, -1, -1) if got[i] != want[i])
    w0 = (first + 7) & ~7
    src = []
    for w in range(w0, min(last + 1, w0 + 8 * 4), 8):
        if w + 8 <= len(got):
            v = struct.unpack(">Q", got[w:w + 8])[0]
            src.append("tag=%d off=%d" % (v >> 40, v & ((1 << 40) - 1)))
    return "bad bytes %d..%d (len %d), words there: %s" % (first, last, last - first + 1, "; ".join(src))


class Conn:
    def __init__(self):
        raw = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        if rcvbuf:
            raw.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, rcvbuf)
        raw.settimeout(60)
        raw.connect((host, port))
        self.s = ssl.create_default_context().wrap_socket(raw, server_hostname=host) if scheme == "https" else raw
        self.buf = b""
        self.reads = 0

    def fill(self):
        chunk = self.s.recv(4096)
        if not chunk:
            raise EOFError("connection closed")
        self.buf += chunk
        self.pace()

    def pace(self):
        self.reads += 1
        if delay_ms and self.reads % 4 == 0:
            time.sleep(delay_ms / 1000)

    def line(self):
        while b"\r\n" not in self.buf:
            self.fill()
        ln, self.buf = self.buf.split(b"\r\n", 1)
        return ln

    def exact(self, n):
        out = bytearray(n)
        have = min(n, len(self.buf))
        out[:have] = self.buf[:have]
        self.buf = self.buf[have:]
        view = memoryview(out)
        while have < n:
            got = self.s.recv_into(view[have:], min(4096, n - have))
            if not got:
                raise EOFError("connection closed")
            have += got
            self.pace()
        return bytes(out)

    def response(self):
        status = self.line()
        headers = {}
        while True:
            ln = self.line()
            if not ln:
                break
            k, _, v = ln.partition(b":")
            headers[k.strip().lower()] = v.strip()
        if headers.get(b"transfer-encoding", b"").lower() == b"chunked":
            body = b""
            while True:
                size = int(self.line().split(b";")[0], 16)
                if size == 0:
                    while self.line():
                        pass
                    break
                body += self.exact(size)
                self.exact(2)
        else:
            body = self.exact(int(headers[b"content-length"]))
        return status, headers, body


pending = list(range(files))
bad = 0
done = 0
conns = 0
closes = 0
while pending:
    c = Conn()
    conns += 1
    batch = pending[:depth]
    c.s.sendall(b"".join(
        ("GET /blob/%d/%d/%d HTTP/1.1\r\nHost: %s\r\nUser-Agent: egress-integrity\r\n\r\n" % (seed, n, size_of(n), host)).encode()
        for n in batch))
    for n in batch:
        try:
            status, headers, body = c.response()
        except (EOFError, OSError):
            break
        pending.remove(n)
        done += 1
        want = expected(n)
        if status.split(b" ")[1] != b"200" or body != want:
            bad += 1
            print("RESULT %s file=%d BAD status=%s %s" % (scheme, n, status.decode(), describe(n, body, want) if status.split(b" ")[1] == b"200" else ""), flush=True)
        if headers.get(b"connection", b"").lower() == b"close":
            closes += 1
            break
    c.s.close()
print("SUMMARY %s files=%d bad=%d connections=%d closed_by_server=%d depth=%d rcvbuf=%d delay_ms=%d" % (
    scheme, done, bad, conns, closes, depth, rcvbuf, delay_ms), flush=True)
sys.exit(min(bad, 100))

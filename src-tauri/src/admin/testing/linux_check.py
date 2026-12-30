#!/usr/bin/python3
"""Broker and bootstrap on a real Linux, behind the real sudo. By hand only.

  sudo -v && python3 linux_check.py            (a throw-away machine)
  python3 linux_check.py --password            (reads a made-up password from
                                                stdin, for sudo and sudo-rs)

Builds the same command as admin/session.rs, answers the prompt only when it
arrives, then checks ping, a root job, its exit code and environment, a cancelled job,
stop, the end of input and a signal. Refuses to run where a session is already open.
"""
import hashlib
import os
import pathlib
import shlex
import socket
import struct
import subprocess
import sys
import time
import uuid

here = pathlib.Path(__file__).resolve().parent.parent
secret = sys.stdin.readline().rstrip("\n").encode() if "--password" in sys.argv else None
run = "/run/user/%d" % os.getuid()
path = run + "/sudo-session.sock" if os.path.isdir(run) else os.path.expanduser("~/.sudo-session/sock")


def start():
    tag = "swarmterm-" + uuid.uuid4().hex
    source = ('TAG = "%s"\nIDLE = 5\n' % tag).encode() + (here / "broker.py").read_bytes()
    boot = (here / "boot.py").read_text().rstrip()
    for name, value in (("TAG", tag), ("LENGTH", len(source)), ("HASH", hashlib.sha256(source).hexdigest())):
        boot = boot.replace("@%s@" % name, str(value))
    command = "/usr/bin/env LC_ALL=C /usr/bin/sudo -k -S -p %s: -- /usr/bin/python3 -I -S -c '%s'" % (tag, boot)
    p = subprocess.Popen(shlex.split(command), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                         stderr=subprocess.PIPE, start_new_session=True)
    os.set_blocking(p.stderr.fileno(), False)
    os.set_blocking(p.stdout.fileno(), False)
    out, err, asked = b"", b"", False
    until = time.time() + 30
    while time.time() < until:
        err += p.stderr.read() or b""
        out += p.stdout.read() or b""
        if (tag + ":").encode() in err and not asked:
            asked = True
            assert secret, "sudo wants a password: use --password"
            p.stdin.write(secret + b"\n")
            p.stdin.flush()
        if (tag + "-ready\n").encode() in out and source:
            p.stdin.write((tag + "-go\n").encode() + source)
            p.stdin.flush()
            source = b""
        if (tag + "-open\n").encode() in out:
            print("open, password asked:", asked)
            return p
        assert p.poll() is None, err.decode()
        time.sleep(0.05)
    raise SystemExit("no session")


def ask(kind, payload=b"", cancel=False):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.connect(path)
    s.sendall(kind + struct.pack(">I", len(payload)) + payload)
    if cancel:
        time.sleep(1)
        return s.close()
    data = b""
    while True:
        chunk = s.recv(65536)
        if not chunk:
            break
        data += chunk
    text = b""
    while data:
        size = struct.unpack(">I", data[1:5])[0]
        if data[:1] == b"X":
            return text, struct.unpack(">i", data[5:9])[0]
        text += data[5:5 + size]
        data = data[5 + size:]
    raise SystemExit("no exit code")


p = start()
info = os.stat(path)
assert info.st_uid == os.getuid() and info.st_mode & 0o777 == 0o600
assert ask(b"P")[1] == 0
assert ask(b"R", b"id -u; echo err >&2; exit 7") == (b"0\nerr\n", 7)
# sudo's own LC_ALL=C must not reach a job.
assert ask(b"R", b'echo "${LC_ALL-unset} $LANG"; python3 -c "print(chr(0x2713))"') == ("unset C.UTF-8\n\u2713\n".encode(), 0)
mark = "/tmp/" + uuid.uuid4().hex
ask(b"R", ("trap 'touch %s; exit' TERM; sleep 60 & wait" % mark).encode(), cancel=True)
time.sleep(3)
assert os.path.exists(mark), "a cancelled job must be stopped"
ask(b"R", ("rm -f " + mark).encode())
assert ask(b"S")[1] == 0
p.wait(20)
assert not os.path.exists(path)
p = start()
p.stdin.close()
p.wait(20)
assert not os.path.exists(path)
p = start()
# A job's parent is the broker. Its end may overtake the job's.
assert ask(b"R", b"kill -TERM $PPID")[1] in (0, -15)
p.wait(20)
assert not os.path.exists(path)
print("all checks passed")

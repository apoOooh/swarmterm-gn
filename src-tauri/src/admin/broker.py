# Root command broker of one admin session (Swarmterm GN).
#
# Never a file on the server: the app sends this text over SSH to a python
# that sudo has just started, which checks its hash before it runs it
# (admin/session.rs). The app puts TAG and IDLE in front of it.
#
# It speaks the protocol of the `sudo-session` skill on the same socket, so
# `~/.sudo-session/sudo-run` works unchanged. Client -> broker: 1 byte kind
# (R=run, P=ping, S=stop), 4 byte big-endian length, payload. Broker ->
# client: frames of 1 byte kind (O=output, X=exit code, E=error), 4 byte
# length, payload.
#
# There is no terminal. INPUT carries only the app's heartbeat. The session
# ends when INPUT closes or falls silent, on S, after IDLE minutes without a
# job and after MAX_MINUTES at the latest, also with a job running. Standard
# output carries fixed words and a job count for the app, never a script.
import os
import pwd
import selectors
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time

MAX_MINUTES = 720
SILENCE = 90
MAX_SCRIPT = 4 * 1024 * 1024
PEERCRED = struct.Struct("3i")

lock = threading.Lock()
state = {"jobs": 0, "active": 0, "last": time.monotonic(), "heard": time.monotonic(), "signal": False}
procs = set()
stopping = threading.Event()
reason = []


def say(word):
    try:
        with lock:
            sys.stdout.write(TAG + "-" + word + "\n")
            sys.stdout.flush()
    except (OSError, ValueError):
        end("closed")


def end(why):
    reason.append(why)
    stopping.set()


def on_signal(*_):
    # Runs between two instructions of the main thread, which may hold the
    # lock inside `stopping`. So no end() here: the main loop looks at this.
    state["signal"] = True


def job_environment():
    # sudo runs with LC_ALL=C so that its messages are known. Jobs get UTF-8.
    env = {name: value for name, value in os.environ.items() if name != "LC_ALL"}
    env["LANG"] = "C.UTF-8"
    return env


def recv_exact(conn, n):
    buf = b""
    while len(buf) < n:
        chunk = conn.recv(n - len(buf))
        if not chunk:
            raise ConnectionError("client went away")
        buf += chunk
    return buf


def send_frame(conn, kind, payload=b""):
    conn.sendall(kind + struct.pack(">I", len(payload)) + payload)


def audit(fd, text):
    if fd is None:
        return
    try:
        os.write(fd, text.encode("utf-8", "replace"))
    except OSError:
        pass


def kill_group(proc, sig):
    try:
        os.killpg(proc.pid, sig)
    except (ProcessLookupError, PermissionError):
        pass


def run_job(conn, script, home, log):
    with lock:
        state["jobs"] += 1
        state["active"] += 1
        n = state["jobs"]
    say("jobs %d" % n)
    stamp = time.strftime("%Y-%m-%d %H:%M:%S")
    text = script.decode("utf-8", "replace").rstrip("\n")
    audit(log, "--- %s job #%d ---\n%s\n" % (stamp, n, text))
    path = None
    proc = None
    rc = 255
    try:
        fd, path = tempfile.mkstemp(prefix="sudo-session-", suffix=".sh")
        with os.fdopen(fd, "wb") as f:
            f.write(script)
        with lock:
            # The end of the session kills what is in `procs`. Nothing may
            # start after it has looked.
            if stopping.is_set():
                raise ConnectionError("session closed")
            proc = subprocess.Popen(
                ["/bin/bash", path],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                cwd=home,
                env=job_environment(),
                start_new_session=True,
            )
            procs.add(proc)
        out = proc.stdout.fileno()
        os.set_blocking(out, False)
        sel = selectors.DefaultSelector()
        sel.register(out, selectors.EVENT_READ, "out")
        sel.register(conn, selectors.EVENT_READ, "conn")
        open_out = True
        while open_out:
            for key, _ in sel.select(timeout=1):
                if key.data == "out":
                    data = os.read(out, 65536)
                    if data:
                        send_frame(conn, b"O", data)
                    else:
                        open_out = False
                elif not conn.recv(1):
                    # Client side went away (cancelled plink): stop the job.
                    raise ConnectionError("client went away")
        rc = proc.wait()
        send_frame(conn, b"X", struct.pack(">i", rc))
    except (ConnectionError, OSError):
        pass
    finally:
        if proc is not None:
            if proc.poll() is None:
                kill_group(proc, signal.SIGTERM)
                try:
                    proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    kill_group(proc, signal.SIGKILL)
                    proc.wait()
            rc = proc.returncode
        if path is not None:
            try:
                os.unlink(path)
            except OSError:
                pass
        with lock:
            procs.discard(proc)
            state["active"] -= 1
            state["last"] = time.monotonic()
        audit(log, "--- job #%d exit %d ---\n" % (n, rc))


def handle(conn, uid, home, log):
    try:
        with conn:
            creds = conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, PEERCRED.size)
            peer = PEERCRED.unpack(creds)[1]
            if peer not in (0, uid):
                send_frame(conn, b"E", b"not allowed")
                return
            head = recv_exact(conn, 5)
            kind, length = head[:1], struct.unpack(">I", head[1:])[0]
            if length > MAX_SCRIPT:
                send_frame(conn, b"E", b"script too large")
                return
            payload = recv_exact(conn, length)
            if kind == b"P":
                send_frame(conn, b"X", struct.pack(">i", 0))
            elif kind == b"S":
                send_frame(conn, b"X", struct.pack(">i", 0))
                end("stop")
            elif kind == b"R":
                run_job(conn, payload, home, log)
            else:
                send_frame(conn, b"E", b"unknown request")
    except (ConnectionError, OSError):
        pass


def listen_to_app():
    while True:
        try:
            data = INPUT.read1(4096)
        except (OSError, ValueError):
            data = b""
        if not data:
            return end("closed")
        state["heard"] = time.monotonic()


def answers(path):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        s.settimeout(5)
        s.connect(path)
        return True
    except OSError:
        return False
    finally:
        s.close()


def as_user(user, uid, gid):
    os.setgroups(os.getgrouplist(user.pw_name, gid))
    os.setegid(gid)
    os.seteuid(uid)


def open_as_user(user, uid, gid):
    """Socket and audit log, created with the user's own rights.

    Both live in folders the user can change. Root must not follow what the
    user (or a program of the user) may have put there.
    """
    groups = os.getgroups()
    as_user(user, uid, gid)
    try:
        own = os.path.join(user.pw_dir, ".sudo-session")
        try:
            os.mkdir(own, 0o700)
        except OSError:
            pass
        run = "/run/user/%d" % uid
        path = os.path.join(run, "sudo-session.sock") if os.path.isdir(run) else os.path.join(own, "sock")
        if answers(path):
            return None, None, None
        try:
            if stat.S_ISSOCK(os.lstat(path).st_mode):
                os.unlink(path)
        except FileNotFoundError:
            pass
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        old = os.umask(0o177)
        try:
            srv.bind(path)
        finally:
            os.umask(old)
        try:
            flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK
            log = os.open(os.path.join(own, "audit.log"), flags, 0o600)
        except OSError:
            log = None
        return srv, path, log
    finally:
        os.seteuid(0)
        os.setegid(0)
        os.setgroups(groups)


def main():
    if os.geteuid() != 0:
        sys.exit("not root")
    uid = int(os.environ["SUDO_UID"])
    gid = int(os.environ["SUDO_GID"])
    user = pwd.getpwuid(uid)
    for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, on_signal)

    srv, path, log = open_as_user(user, uid, gid)
    if srv is None:
        say("busy")
        return
    try:
        srv.listen(8)
        srv.settimeout(1)
        started = state["last"] = state["heard"] = time.monotonic()
        threading.Thread(target=listen_to_app, daemon=True).start()
        say("open")
        while not stopping.is_set():
            now = time.monotonic()
            with lock:
                idle = state["active"] == 0 and now - state["last"] > IDLE * 60
            if state["signal"]:
                end("closed")
            elif now - started > MAX_MINUTES * 60:
                end("max")
            elif now - state["heard"] > SILENCE:
                end("silent")
            elif idle:
                end("idle")
            else:
                try:
                    conn, _ = srv.accept()
                except socket.timeout:
                    continue
                conn.settimeout(None)
                threading.Thread(target=handle, args=(conn, uid, user.pw_dir, log), daemon=True).start()
    finally:
        stopping.set()
        srv.close()
        for sig, patience in ((signal.SIGTERM, 5), (signal.SIGKILL, 5)):
            with lock:
                running = list(procs)
            for proc in running:
                kill_group(proc, sig)
            until = time.monotonic() + patience
            while time.monotonic() < until:
                with lock:
                    if not procs:
                        break
                time.sleep(0.05)
        # The socket is in a folder of the user, so with the user's rights.
        # Root is not needed again.
        try:
            as_user(user, uid, gid)
            os.unlink(path)
        except OSError:
            pass
        say("end " + (reason[0] if reason else "closed"))


if __name__ == "__main__":
    try:
        main()
    finally:
        # Threads may still wait for a client or for INPUT.
        os._exit(0)

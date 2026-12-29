# Just enough of Linux for broker.py to run in the Rust tests on Windows.
# Jobs need a real Linux: see linux_check.py.
import os, signal, socket, stat, struct, sys, types

HOME = os.environ["SHIM_HOME"]
sys.modules["pwd"] = types.SimpleNamespace(getpwuid=lambda _: types.SimpleNamespace(pw_dir=HOME))
os.geteuid = lambda: 0
os.seteuid = os.setegid = lambda _: None
os.O_NOFOLLOW = os.O_NONBLOCK = 0
os.killpg = lambda *_: None
signal.SIGHUP = signal.SIGTERM
signal.SIGKILL = signal.SIGTERM
stat.S_ISSOCK = lambda _: True
socket.AF_UNIX = socket.AF_INET
socket.SO_PEERCRED = 17
Plain = socket.socket


class Unix(Plain):
    """A loopback port whose number is kept in the file named by the path."""

    def bind(self, path):
        super().bind(("127.0.0.1", 0))
        with open(path, "x") as f:
            f.write(str(self.getsockname()[1]))

    def connect(self, path):
        try:
            with open(path) as f:
                port = int(f.read())
        except ValueError:
            raise OSError("no port")
        super().connect(("127.0.0.1", port))

    def getsockopt(self, *_):
        return struct.pack("3i", 1, int(os.environ.get("SHIM_PEER", "1000")), 1000)


socket.socket = Unix

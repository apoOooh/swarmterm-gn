# Just enough of Linux for broker.py to run in the Rust tests on Windows.
# Jobs need a real Linux: see linux_check.py.
import os, signal, socket, stat, struct, sys, types

HOME = os.environ["SHIM_HOME"]
sys.modules["pwd"] = types.SimpleNamespace(getpwuid=lambda _: types.SimpleNamespace(pw_dir=HOME, pw_name="someone"))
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

# "NAME = old" -> "NAME = new" lines, so that a test need not wait for a real
# limit. After the bootstrap has checked the hash of the original text.
LIMITS = [pair.split("->") for pair in os.environ.get("SHIM_LIMITS", "").split(";") if pair]
plain_compile = compile


def compile(source, *rest):
    for old, new in LIMITS:
        lines = source.decode().split("\n")
        assert lines.count(old) == 1, old
        source = "\n".join(new if line == old else line for line in lines).encode()
    return plain_compile(source, *rest)


class Words:
    """Standard output that also keeps what the bootstrap and the broker say."""

    def __init__(self, raw):
        self.raw = raw

    def write(self, text):
        with open(os.path.join(HOME, "words"), "a") as f:
            f.write(text)
        return self.raw.write(text)

    def flush(self):
        self.raw.flush()


sys.stdout = Words(sys.stdout)


class Tee:
    """Standard input that keeps what the bootstrap and the broker read."""

    def __init__(self, raw):
        self.raw = raw

    def keep(self, data):
        with open(os.path.join(HOME, "boot-input"), "ab") as f:
            f.write(data)
        return data

    def readline(self):
        return self.keep(self.raw.readline())

    def read(self, n):
        return self.keep(self.raw.read(n))

    def read1(self, n):
        return self.keep(self.raw.read1(n))


sys.stdin = types.SimpleNamespace(buffer=Tee(sys.stdin.buffer))
os.getgroups = lambda: [0]
os.getgrouplist = lambda *_: [1000]
os.setgroups = lambda _: None

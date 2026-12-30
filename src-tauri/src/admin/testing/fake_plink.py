"""Stands in for plink, sshd and sudo in the Rust tests. No network.

usage: fake_plink.py MODE FOLDER <the arguments of plink>

sudo is imitated as its sources read a password from a pipe: one byte at a
time up to the line feed. Everything read as a password goes to
FOLDER/asked, everything the bootstrap would get goes to the real bootstrap.
"""
import os
import re
import subprocess
import sys
import time

mode, folder, args = sys.argv[1], sys.argv[2], sys.argv[3:]
PASSWORD = "p\u00e4ss w\u00f6rd \u2713".encode()


def tell(text):
    os.write(2, text.encode())


def note(name, data):
    with open(os.path.join(folder, name), "ab") as f:
        f.write(data)


note("args", "\n".join(args).encode())
note("env", "\n".join(sorted(os.environ)).encode())
if mode == "network":
    tell("FATAL ERROR: Network error: Connection refused\n")
    sys.exit(1)
if mode == "host-key":
    tell("FATAL ERROR: Host key did not appear in manually configured list\n")
    sys.exit(1)
if mode == "ssh-key":
    tell("FATAL ERROR: No supported authentication methods available (server sent: publickey)\n")
    sys.exit(1)
if mode == "key":
    tell("Looking up host\nHost key fingerprint is:\r\nssh-ed25519 255 SHA256:" + "k" * 43 + "\r\n")
    tell("FATAL ERROR: Host key did not appear in manually configured list\n")
    sys.exit(1)
if mode == "stuck":
    time.sleep(60)
if mode == "hang":
    os.read(0, 1)
    sys.exit(0)

command = args[-1]
found = re.fullmatch(
    r"/usr/bin/env LC_ALL=C /usr/bin/sudo -k -S -p (\S+) -- /usr/bin/python3 -I -S -c '([^'\\!%\n]+)'", command)
if not found:
    tell("unexpected command\n")
    sys.exit(2)
ask, boot = found.groups()
tell("Welcome. Password: \n")
if mode in ("traced", "traced-nopasswd"):
    # `set -x` in a start-up file of the login shell repeats the command.
    tell("+ " + args[-1].replace("'", "") + "\n")


def line():
    data = b""
    while True:
        byte = os.read(0, 1)
        if byte in (b"", b"\n", b"\r"):
            note("asked", data + byte)
            return data if byte else None
        data += byte


if mode == "otp":
    tell("Verification code: ")
    line()
    sys.exit(1)
if mode == "rs-otp":
    tell("[sudo: " + ask + "] Verification code: ")
    line()
    sys.exit(1)
if mode == "sudoer":
    tell(ask)
    line()
    tell("\nsomeone is not in the sudoers file.\n")
    sys.exit(1)
if mode == "unknown":
    tell(ask)
    line()
    tell("\nsudo: account validation failure\n")
    sys.exit(1)
if mode == "dropped":
    tell(ask)
    line()
    tell("\nFATAL ERROR: Remote side unexpectedly closed network connection\n")
    sys.exit(1)
if not mode.endswith("nopasswd"):
    for attempt in range(1 if mode == "one-try" else 3):
        if mode == "rs":
            # In pieces, as a slow connection delivers it.
            half = len(ask) // 2
            tell("[sudo: " + ask[:half])
            tell(ask[half:] + "] Pass")
            tell("word: ")
        else:
            tell(ask)
        got = line()
        if got is None:
            sys.exit(1)
        if got == PASSWORD:
            break
        tell("\nSorry, try again.\n")
    else:
        tell("sudo: 3 incorrect password attempts\n")
        sys.exit(1)

if mode == "leftover":
    # A sudo that hands on something it should not. The bootstrap drops it.
    changed = boot.replace('iter(f.readline,b"")', 'iter(lambda c=[b"secret\\n"]:c.pop() if c else f.readline(),b"")')
    assert changed != boot
    boot = changed
if mode == "damaged":
    boot = boot.replace("hexdigest()==\"", "hexdigest()==\"0")
LIMITS = {
    "idle": "IDLE = 120->IDLE = 0.001",
    "silent": "SILENCE = 90->SILENCE = 1",
    "max": "MAX_MINUTES = 720->MAX_MINUTES = 0.001",
}
special = {"SHIM_LIMITS": LIMITS.get(mode, ""), "SHIM_PEER": "4242" if mode == "stranger" else "1000"}
shim = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "shim.py"), encoding="utf-8").read()
sys.exit(subprocess.call([sys.executable, "-I", "-S", "-c", shim + "\n" + boot],
                         env={**os.environ, "SHIM_HOME": folder, "SUDO_UID": "1000", "SUDO_GID": "1000", **special}))

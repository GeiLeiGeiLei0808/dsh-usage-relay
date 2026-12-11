"""Audit the staged repository for content that must not be published.

Only GENERIC patterns live here. Real values (a specific broker address, a
password, a device name) must never be written into this file, because this
file is published: a "detection rule" containing the secret is the leak.

Run before the first commit and before every push.
"""
import os
import re
import subprocess
import sys

ROOT = sys.argv[1] if len(sys.argv) > 1 else "."

# Generic shapes only.
PATTERNS = [
    # A Windows user directory such as C:\Users\<name>
    ("home path", r"[A-Za-z]:\\+Users\\+[A-Za-z0-9._-]+"),
    # A Unix home directory
    ("unix home", r"/home/[A-Za-z0-9._-]+"),
    # Any private LAN address. The only allowed exception is the generic
    # documentation example 192.168.1.100.
    ("private ip", r"192\.168\.(?!1\.100\b)\d{1,3}\.\d{1,3}"),
    # Other RFC1918 ranges
    ("private ip", r"\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b"),
    ("private ip", r"\b172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b"),
    # Any email address
    ("email", r"[\w.+-]+@[\w-]+\.[A-Za-z]{2,}"),
    # JSON Web Tokens
    ("jwt", r"eyJhbGci[A-Za-z0-9._-]{10,}"),
    # Home Assistant device notify services, except the documented placeholder
    # and the event type.
    ("notify service", r"mobile_app_(?!your_phone|notification_action)[a-z0-9_]+"),
    # DSH session identifiers
    ("session id", r"session-[0-9a-f]{8}-"),
    # Credential-looking assignments in non-code files
    ("inline secret", r"(?i)(password|passwd|token|secret)\s*[:=]\s*['\"][^'\"]{4,}['\"]"),
]

# These files legitimately describe the patterns they look for.
ALLOW = {
    "scripts/audit-portability.py",
    "scripts/audit-encoding.py",
    "scripts/audit-staged.py",
}


def staged_files():
    out = subprocess.run(
        ["git", "diff", "--cached", "--name-only"],
        cwd=ROOT, capture_output=True, text=True, check=True,
    ).stdout
    return [line for line in out.splitlines() if line.strip()]


def main() -> int:
    files = staged_files()
    print(f"staged files: {len(files)}")
    problems = []
    for name in files:
        path = os.path.join(ROOT, name)
        if not os.path.isfile(path):
            continue
        if not name.endswith((".js", ".mjs", ".json", ".md", ".yml", ".yaml", ".svg", ".py", ".gitignore", ".gitattributes")):
            continue
        try:
            text = open(path, encoding="utf-8").read()
        except UnicodeDecodeError:
            problems.append(f"{name}: not valid UTF-8")
            continue
        if name in ALLOW:
            continue
        for label, pattern in PATTERNS:
            for match in re.finditer(pattern, text):
                problems.append(f"{name}: {label} -> {match.group(0)!r}")

    if problems:
        print(f"PROBLEMS ({len(problems)}):")
        for item in problems:
            print("  -", item)
        return 1

    print("no sensitive content found in staged files")
    return 0


sys.exit(main())

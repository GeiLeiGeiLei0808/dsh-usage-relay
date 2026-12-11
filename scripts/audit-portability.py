"""Audit the plugin for portability: imports, packaging, hard-coded paths.

Run before publishing. A plugin that only works on the author's machine is the
exact failure mode this catches.
"""
import json
import os
import re
import sys

ROOT = sys.argv[1] if len(sys.argv) > 1 else "."

problems = []

# ---- relative imports must resolve ---------------------------------------
IMPORT_RE = re.compile(r"""from\s+['"](\.[^'"]+)['"]""")
for name in sorted(os.listdir(ROOT)):
    if not name.endswith(".js"):
        continue
    path = os.path.join(ROOT, name)
    text = open(path, encoding="utf-8").read()
    for match in IMPORT_RE.finditer(text):
        rel = match.group(1)
        target = os.path.normpath(os.path.join(ROOT, rel))
        if not os.path.exists(target):
            problems.append(f"{name}: missing import target {rel}")

# ---- bare imports must be node: builtins or known host packages ----------
BARE_RE = re.compile(r"""from\s+['"]([^.'"][^'"]*)['"]""")
for name in sorted(os.listdir(ROOT)):
    if not name.endswith(".js"):
        continue
    text = open(os.path.join(ROOT, name), encoding="utf-8").read()
    for match in BARE_RE.finditer(text):
        spec = match.group(1)
        if spec.startswith("node:"):
            continue
        problems.append(f"{name}: external dependency {spec!r} (bundle it or use node:)")

# ---- package.json files must cover every runtime module ------------------
pkg = json.load(open(os.path.join(ROOT, "package.json"), encoding="utf-8"))
files = pkg.get("files", [])
runtime = {
    name
    for name in os.listdir(ROOT)
    if (name.endswith(".js") and not name.startswith("selftest"))
    or name in {"cordis.patch.yml", "icon.svg"}
}
for name in sorted(runtime):
    if name in files:
        continue
    if any(f.endswith("*") and name.startswith(f[:-1]) for f in files):
        continue
    problems.append(f"package.json files: {name} not listed (npm pack would drop it)")

# ---- no absolute home paths, no credentials, no personal identifiers -----
FORBIDDEN = [
    r"C:\\Users\\[A-Za-z0-9]+",
    r"/home/[a-z0-9_]+",
    # Any private LAN address, except the documentation example.
    r"192\.168\.(?!1\.100\b)\d{1,3}\.\d{1,3}",
    r"\beyJhbGci[A-Za-z0-9._-]+",          # JWT
    # A real device notify service, but not the HA event type.
    r"mobile_app_(?!your_phone|notification_action)[a-z0-9_]+",
    r"session-[0-9a-f]{8}-",                # a real session id
]
for name in sorted(os.listdir(ROOT)):
    path = os.path.join(ROOT, name)
    if not os.path.isfile(path):
        continue
    if not name.endswith((".js", ".mjs", ".json", ".md", ".yml", ".yaml", ".svg")):
        continue
    text = open(path, encoding="utf-8").read()
    for pattern in FORBIDDEN:
        for found in re.findall(pattern, text):
            problems.append(f"{name}: forbidden content {found!r} (pattern {pattern})")

print(f"scanned: {ROOT}")
if problems:
    print(f"PROBLEMS: {len(problems)}")
    for item in problems:
        print("  -", item)
    sys.exit(1)
print("no portability problems found")

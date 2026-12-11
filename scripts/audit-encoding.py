"""Find mojibake / replacement characters in the plugin's text files.

Every file must be clean UTF-8: garbled comments are a bad look in a published
repo and a sign that an earlier write used the wrong code page.

Characters are expressed as escapes so this script survives any code page.
"""
import os
import re
import sys

ROOT = sys.argv[1] if len(sys.argv) > 1 else "."

# \u00c0-\u00ff  latin-1 supplement left behind by mis-decoded UTF-8
# \ue000-\uf8ff  private use area: broken glyphs from an earlier bad write
# \u9225 \u922b  the two CJK lookalikes that appeared when GBK ate UTF-8
MOJIBAKE = re.compile("[\u00c0-\u00ff\ue000-\uf8ff\u9225\u922b]")

# Whole sequences that only appear when GBK was applied to UTF-8 bytes.
KNOWN_BAD = [
    "\u6d93\u5a04\u5a04",   # 涓婃姤
    "\u95c7\u20ac",         # 闇€
    "\u7ec0\u6d2a",         # 绌洪
    "\u95ef\u5900",         # 閫夐
]


def main() -> int:
    hits = 0
    for name in sorted(os.listdir(ROOT)):
        path = os.path.join(ROOT, name)
        if not os.path.isfile(path):
            continue
        if not name.endswith((".js", ".mjs", ".json", ".md", ".yml", ".yaml", ".svg")):
            continue
        try:
            text = open(path, encoding="utf-8").read()
        except UnicodeDecodeError as error:
            print(f"{name}: NOT VALID UTF-8: {error}")
            hits += 1
            continue
        for lineno, line in enumerate(text.splitlines(), 1):
            bad = MOJIBAKE.findall(line)
            if bad:
                print(f"{name}:{lineno}: suspicious chars {bad[:6]} :: {line.strip()[:90]}")
                hits += 1
            for seq in KNOWN_BAD:
                if seq in line:
                    print(f"{name}:{lineno}: known mojibake :: {line.strip()[:90]}")
                    hits += 1
    print()
    print("clean" if hits == 0 else f"{hits} suspicious line(s)")
    return 0 if hits == 0 else 1


sys.exit(main())

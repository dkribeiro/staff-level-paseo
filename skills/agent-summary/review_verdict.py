#!/usr/bin/env python3
import re
import sys
from pathlib import Path

LABELS = ("confirmed", "contradicted (material)", "contradicted (clerical)", "not checkable")
CLAIM = re.compile(r"^- (\[Result\] )?.*→\s*(" + "|".join(re.escape(label) for label in LABELS) + r")\s*$")


def section(text, title):
    match = re.search(rf"^## {re.escape(title)}\s*\n(.*?)(?=^## |\Z)", text, re.S | re.M)
    return match.group(1) if match else None


def verdict(claims):
    if any(label == "contradicted (material)" for _, label in claims):
        return "unsupported"
    if any(result and label == "not checkable" for result, label in claims):
        return "sound with gaps"
    return "sound"


def main(path):
    text = Path(path).read_text()
    body = section(text, "Claims checked")
    if body is None:
        sys.exit(f"{path}: no '## Claims checked' section")
    lines = [line for line in body.splitlines() if line.startswith("- ")]
    bad = [line for line in lines if not CLAIM.match(line)]
    if bad or not lines:
        sys.exit(f"{path}: claim lines must end with '→ <label>', label one of {LABELS}:\n" + "\n".join(bad or ["(no claim lines)"]))
    claims = [(bool(m.group(1)), m.group(2)) for m in map(CLAIM.match, lines)]
    counts = ", ".join(f"{sum(label == name for _, label in claims)} {name}" for name in LABELS)
    result = f"## Verdict\n{verdict(claims)}\n\nComputed by review_verdict.py from {len(claims)} claims: {counts}.\n"
    text = re.sub(r"^## Verdict\s*\n.*\Z", "", text, flags=re.S | re.M).rstrip() + "\n\n" + result
    Path(path).write_text(text)
    print(verdict(claims))


if __name__ == "__main__":
    main(sys.argv[1])

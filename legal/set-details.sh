#!/usr/bin/env bash
# Fill in the contact email and operator name on the legal pages.
#   bash legal/set-details.sh 'contact@example.com' 'Your Name'
# The operator name is optional; without it the pages say "the creator of Floats".
set -euo pipefail
cd "$(dirname "$0")"
email="${1:?usage: set-details.sh EMAIL [OPERATOR NAME]}"
name="${2:-}"
case "$email" in *@*.*) ;; *) echo "That doesn't look like an email address." >&2; exit 1 ;; esac
for f in privacy.html terms.html; do
  python3 - "$f" "$email" "$name" <<'PY'
import sys, re, html
f, email, name = sys.argv[1:4]
s = open(f, encoding='utf-8').read()
s = re.sub(r'(<a class="contact" href="mailto:)[^"]*(">)[^<]*(</a>)',
           lambda m: m.group(1) + html.escape(email, quote=True) + m.group(2) + html.escape(email) + m.group(3), s)
if name:
    s = re.sub(r'(<span class="operator">)[^<]*(</span>)', lambda m: m.group(1) + html.escape(name) + m.group(2), s)
open(f, 'w', encoding='utf-8').write(s)
PY
done
echo "Updated privacy.html and terms.html."

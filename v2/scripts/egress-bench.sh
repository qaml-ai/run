#!/usr/bin/env bash
# Egress throughput cases, run inside a sandbox (scripts/egress-bench.ts) or any Debian container
# (tests/egress-throughput-container.test.ts). Prints `BENCH <case> bytes=<n> s=<sec> MBps=<MB/s> [msPerReq=<ms>]`.
set -u
M=https://deb.debian.org/debian/dists/trixie/main
H=http://deb.debian.org/debian/dists/trixie/main
CURL=(curl --silent --show-error --fail --max-time 300 --output /dev/null)

line() { # case bytes seconds [requests]
  awk -v c="$1" -v b="$2" -v s="$3" -v n="${4:-0}" 'BEGIN {
    printf "BENCH %-14s bytes=%-9d s=%-7.2f MBps=%-6.2f", c, b, s, (s > 0 ? b / s / 1e6 : 0);
    if (n > 0) printf " msPerReq=%.0f", s * 1000 / n; printf "\n" }'
}
now() { date +%s.%N; }
since() { awk -v a="$1" -v b="$(now)" 'BEGIN { print b - a }'; }

one() { # case url
  local out
  if out=$("${CURL[@]}" --write-out '%{size_download} %{time_total} %{time_connect} %{time_appconnect} %{time_starttransfer}' "$2" 2>&1); then
    read -r bytes total conn tls ttfb <<<"$out"
    line "$1" "$bytes" "$total"
    echo "BENCH-DETAIL $1 connect=${conn}s tls=${tls}s ttfb=${ttfb}s"
  else
    echo "BENCH $1 FAILED: $out"
  fi
}

one big-https "$M/binary-amd64/Packages.gz"
one big-http "$H/binary-amd64/Packages.gz"
one big2-https "$M/Contents-amd64.gz"

# Four downloads at once: aggregate throughput (a per-connection cap scales, a shared cap does not).
t=$(now); total=0
for f in binary-amd64/Packages.gz Contents-amd64.gz binary-arm64/Packages.gz binary-amd64/Packages.xz; do
  "${CURL[@]}" --write-out '%{size_download}\n' "$M/$f" >"/tmp/eb.par.$RANDOM" &
done
wait
for f in /tmp/eb.par.*; do total=$((total + $(cat "$f"))); rm -f "$f"; done
line parallel4 "$total" "$(since "$t")"

# 50 small requests on one kept-alive connection (one curl, many URLs).
urls=(); for i in $(seq 1 50); do urls+=("$M/binary-amd64/Release?i=$i"); done
t=$(now)
"${CURL[@]}" "${urls[@]}" 2>/dev/null >/dev/null; rc=$?
[ $rc -eq 0 ] && line small-keepalive $((50 * 116)) "$(since "$t")" 50 || echo "BENCH small-keepalive FAILED rc=$rc"

# 20 small requests, each a new connection (and TLS handshake).
t=$(now); ok=0
for i in $(seq 1 20); do "${CURL[@]}" "$M/binary-amd64/Release?n=$i" 2>/dev/null && ok=$((ok + 1)); done
line small-newconn $((ok * 116)) "$(since "$t")" 20

# apt index fetch, as an unprivileged user into a scratch directory (no install).
if command -v apt-get >/dev/null; then
  d=$(mktemp -d /tmp/eb.apt.XXXX); mkdir -p "$d/lists/partial" "$d/cache/archives/partial"
  kr=/usr/share/keyrings/debian-archive-keyring.gpg
  printf 'deb [signed-by=%s] https://deb.debian.org/debian trixie main\ndeb [signed-by=%s] https://deb.debian.org/debian trixie-updates main\ndeb [signed-by=%s] https://deb.debian.org/debian-security trixie-security main\n' "$kr" "$kr" "$kr" >"$d/sources.list"
  t=$(now)
  if out=$(apt-get update -o Dir::Etc::SourceList="$d/sources.list" -o Dir::Etc::SourceParts=/dev/null \
      -o Dir::State::Lists="$d/lists" -o Dir::Cache="$d/cache" -o Debug::NoLocking=1 -o APT::Sandbox::User="$(id -un)" \
      -o Acquire::Languages=none 2>&1); then
    s=$(since "$t")
    fetched=$(grep -o 'Fetched [0-9.]* [kMG]B' <<<"$out" | tail -1)
    bytes=$(awk -v f="${fetched#Fetched }" 'BEGIN { split(f, a, " "); m = (a[2] == "kB" ? 1e3 : a[2] == "MB" ? 1e6 : 1e9); printf "%d", a[1] * m }')
    line apt-update "$bytes" "$s"; echo "BENCH-DETAIL apt-update ${fetched:-?}"
  else
    echo "BENCH apt-update FAILED: $(tail -3 <<<"$out" | tr '\n' ' ')"
  fi
  rm -rf "$d"
fi

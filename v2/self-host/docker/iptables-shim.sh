#!/bin/sh
# iptables wrapper for kernels without xt_socket (CONFIG_NETFILTER_XT_MATCH_SOCKET):
# rewrite "-m socket [--transparent]" into the native nftables socket expression.
name=$(basename "$0")
real="/usr/sbin/xtables-nft-multi"
echo "$name $*" >> /tmp/iptables.log
case " $* " in
  *" -m socket"*)
    fam=ip; [ "$name" = ip6tables ] && fam=ip6
    # Expected form: -t mangle -A|-I CHAIN [-p tcp] -m socket [--transparent] -j TARGET
    table=filter; chain=""; proto=""; target=""; op=add
    while [ $# -gt 0 ]; do
      case "$1" in
        -t) table=$2; shift;;
        -A) chain=$2; op=add; shift;;
        -I) chain=$2; op=insert; shift;;
        -p) proto=$2; shift;;
        -j) target=$2; shift;;
        -w|--wait) ;;
      esac; shift
    done
    tl=$(echo "$target" | tr A-Z a-z)
    case "$tl" in accept|drop|return) verdict=$tl;; *) verdict="jump $target";; esac
    nft add table $fam "$table"
    case "$chain" in
      PREROUTING) nft add chain $fam "$table" PREROUTING "{ type filter hook prerouting priority -150; policy accept; }";;
      OUTPUT) nft add chain $fam "$table" OUTPUT "{ type route hook output priority -150; policy accept; }";;
      *) nft add chain $fam "$table" "$chain";;
    esac
    case "$verdict" in jump*) nft add chain $fam "$table" "$target";; esac
    exec nft "$op" rule $fam "$table" "$chain" ${proto:+meta l4proto $proto} socket transparent 1 counter $verdict
    ;;
esac
case " $* " in
  # A chain this shim made already exists; iptables -N would fail on it.
  *" -N "*) out=$("$real" "$name" "$@" 2>&1) || { echo "$out" | grep -q "exists" || { echo "$out" >&2; exit 1; }; }; exit 0;;
esac
exec "$real" "$name" "$@"

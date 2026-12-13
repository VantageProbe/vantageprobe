#!/bin/bash
# Probe testbed: src -- r1 -+- ra -+- dst (10.9.9.9)
#                           +- rb -+
# Two equal-cost branches between r1 and dst. Everything is a network namespace joined by veth pairs.
# usage: testbed.sh up | down | mtu <bytes> | loss <pct> | noloss | ratelimit on|off | blackhole on|off
set -e
NS="src r1 ra rb dst"
x() { ip netns exec "$@"; }
link() { # ns1 if1 addr1 ns2 if2 addr2
  ip link add "$2" type veth peer name "$5"
  ip link set "$2" netns "$1"; ip link set "$5" netns "$4"
  x "$1" ip addr add "$3/30" dev "$2"; x "$4" ip addr add "$6/30" dev "$5"
  x "$1" ip link set "$2" up; x "$4" ip link set "$5" up
}
case "$1" in
up)
  "$0" down 2>/dev/null || true
  for n in $NS; do ip netns add $n; x $n ip link set lo up
    x $n sysctl -qw net.ipv4.ip_forward=1 net.ipv4.conf.all.rp_filter=0 net.ipv4.conf.default.rp_filter=0; done
  link src s0 10.0.1.1 r1 r1s 10.0.1.2
  link r1 r1a 10.0.2.1 ra ra1 10.0.2.2
  link r1 r1b 10.0.3.1 rb rb1 10.0.3.2
  link ra raD 10.0.4.1 dst dRa 10.0.4.2
  link rb rbD 10.0.5.1 dst dRb 10.0.5.2
  x dst ip addr add 10.9.9.9/32 dev lo
  x src ip route add default via 10.0.1.2
  x r1 ip route add 10.9.9.9/32 nexthop via 10.0.2.2 dev r1a nexthop via 10.0.3.2 dev r1b
  x r1 sysctl -qw net.ipv4.fib_multipath_hash_policy=1       # hash on the 4-tuple, so ports pick the branch
  x ra ip route add 10.9.9.9/32 via 10.0.4.2; x rb ip route add 10.9.9.9/32 via 10.0.5.2
  for r in ra rb; do x $r ip route add 10.0.1.0/24 via $([ $r = ra ] && echo 10.0.2.1 || echo 10.0.3.1); done
  x dst ip route add 10.0.1.0/24 via 10.0.4.1
  x dst ip route add 10.0.2.0/24 via 10.0.4.1; x dst ip route add 10.0.3.0/24 via 10.0.5.1
  x dst sysctl -qw net.ipv4.icmp_ratelimit=0 net.ipv4.icmp_ratemask=0
  for r in r1 ra rb; do x $r sysctl -qw net.ipv4.icmp_ratelimit=0; done   # off unless a test turns it on
  x src ping -c1 -W1 10.9.9.9 >/dev/null && echo "testbed up: src can reach 10.9.9.9"
  ;;
down) for n in $NS; do ip netns del $n 2>/dev/null || true; done ;;
mtu)  for p in "raD dst:dRa" ; do :; done
      x ra ip link set raD mtu $2; x dst ip link set dRa mtu $2
      x rb ip link set rbD mtu $2; x dst ip link set dRb mtu $2; echo "branch-to-dst links mtu=$2" ;;
loss) x dst nft flush ruleset 2>/dev/null || true
      x dst nft add table ip f; x dst nft 'add chain ip f c { type filter hook input priority 0; }'
      x dst nft "add rule ip f c ip daddr 10.9.9.9 numgen random mod 100 < $2 drop"; echo "dst drops $2% of arriving packets" ;;
noloss) x dst nft flush ruleset 2>/dev/null || true ;;
ratelimit) v=0; [ "$2" = on ] && v=1000
      # 1 token/s with a burst of 6, the stock Linux default, on the first router only
      x r1 sysctl -qw net.ipv4.icmp_ratelimit=$v; x r1 sysctl -qw net.ipv4.icmp_ratemask=6168; echo "r1 icmp_ratelimit=$v" ;;
blackhole) x ra nft flush ruleset 2>/dev/null; x rb nft flush ruleset 2>/dev/null
      if [ "$2" = on ]; then for r in ra rb; do x $r nft add table ip f; x $r nft 'add chain ip f o { type filter hook output priority 0; }'
          x $r nft 'add rule ip f o icmp type destination-unreachable drop'; done; fi; echo "frag-needed messages: $2 -> dropped=$2" ;;
esac

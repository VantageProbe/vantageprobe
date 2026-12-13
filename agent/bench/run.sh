#!/bin/bash
# Runs the probe measurements on a throwaway network of namespaces. Needs Linux, root, ip, nft and mtr.
#   ./run.sh all | accuracy | resources | ecmp | mtu | loss | udp | udp
# Output goes to .out/. Nothing outside the namespaces is touched; `down` removes them.
set -e
cd "$(dirname "$0")"
OUT=.out
mkdir -p $OUT
export GOFLAGS=-mod=mod GOPROXY=off
build() { go build -o $OUT/pb . ; }
x() { ip netns exec src "$@"; }

# accuracy: run one prober while a separate process records the kernel's own timestamp of every packet, then compare.
# label, kind (native|mtr), then prober arguments. CYCLES, INTERVAL and HOG=1 (four busy threads) change the conditions.
one() {
  local label=$1 kind=$2; shift 2
  local C=${CYCLES:-200} I=${INTERVAL:-0.02} hog=""
  x $OUT/pb capture -i s0 -o $OUT/$label.truth -d "$(python3 -c "print(int($C*$I)+9)")s" & local cp=$!
  sleep 0.5
  if [ -n "$HOG" ]; then x $OUT/pb hog 60s & hog=$!; sleep 0.3; fi
  if [ "$kind" = mtr ]; then
    x mtr -n -j -c $C -i $I 10.9.9.9 > $OUT/$label.json 2>/dev/null; wait $cp
    echo "== $label"; $OUT/pb compare -truth $OUT/$label.truth -mtr $OUT/$label.json
  else
    x $OUT/pb trace -c $C -i $I -dump $OUT/$label.dump "$@" > $OUT/$label.json; wait $cp
    echo "== $label"; $OUT/pb compare -truth $OUT/$label.truth -dump $OUT/$label.dump
  fi
  if [ -n "$hog" ]; then kill $hog 2>/dev/null || true; fi
  wait 2>/dev/null || true
}

accuracy() {
  local G="-churn-live 256 -churn-rate 400"
  one mtr_idle mtr
  one go_poller_idle native -io poller
  one go_kernel_idle native -io syscall
  one go_kernel_gc native -io syscall $G
  GOMAXPROCS=1 one go_kernel_gc_1core native -io syscall $G
  GOMAXPROCS=1 one go_poller_gc_1core native -io poller $G
  HOG=1 one mtr_cpuhog mtr
  HOG=1 one go_kernel_gc_cpuhog native -io syscall $G
}

resources() {
  echo "10 probes per hop, 0.2 s apart, 15 runs each (a process: start, probe, exit):"
  echo -n "  mtr         "; x $OUT/pb measure -n 15 -- mtr -n -j -c 10 -i 0.2 10.9.9.9
  echo -n "  native      "; x $OUT/pb measure -n 15 -- $OUT/pb trace -c 10 -i 0.2
  echo "mtr as the agent starts it (default 1 s between rounds):"
  echo -n "  mtr         "; x $OUT/pb measure -n 3 -- mtr -n -j -c 10 10.9.9.9
}

ecmp() {
  echo "mtr from four source ports:"
  for sp in 40000 40001 40002 40003; do
    echo -n "  -L $sp: "; x mtr -n -j -c 10 -i 0.1 -u -L $sp 10.9.9.9 | python3 -c "
import json,sys; print([(h['count'],h['host']) for h in json.load(sys.stdin)['report']['hubs']])"
  done
  echo "native, 16 flows:"; x $OUT/pb ecmp -flows 16
}

mtu() {
  for sc in "1500 off" "1400 off" "1280 off" "1400 on"; do set -- $sc
    ./testbed.sh mtu $1 >/dev/null; ./testbed.sh blackhole $2 >/dev/null; x ip route flush cache
    echo -n "  link MTU $1, announcement dropped=$2: "; x $OUT/pb mtu
  done
  ./testbed.sh mtu 1500 >/dev/null; ./testbed.sh blackhole off >/dev/null
}

loss() {
  local C=100 I=0.05
  show() { x $OUT/pb trace -c $C -i $I > $OUT/loss_native.json; x mtr -n -j -c $C -i $I 10.9.9.9 > $OUT/loss_mtr.json
    echo "== $1"; echo " mtr:"; $OUT/pb classify -f $OUT/loss_mtr.json; echo " native:"; $OUT/pb classify -f $OUT/loss_native.json; }
  ./testbed.sh noloss; ./testbed.sh ratelimit on
  show "the first router limits its replies (nothing is lost)"
  ./testbed.sh ratelimit off; ./testbed.sh loss 30
  show "30% of packets are lost at the target"
  ./testbed.sh noloss
}

# udp: what the NTP and UDP checks read (a clock before the send and after the reply) against the wire, and against the kernel's stamps
udp() {
  local G="-churn-live 256 -churn-rate 400" L
  ip netns exec dst $OUT/pb udpecho & local ep=$!
  sleep 0.5
  for L in "idle|X=1|" "gc_1core|GOMAXPROCS=1|$G" "cpu_hog|X=1|$G"; do
    IFS='|' read -r label envv extra <<<"$L"
    x $OUT/pb capture -i s0 -o $OUT/udp_$label.truth -d 9s & local cp=$!; sleep 0.5
    local hg=""
    if [ "$label" = cpu_hog ]; then x $OUT/pb hog 12s & hg=$!; sleep 0.3; fi
    x env $envv $OUT/pb udp -c 300 -dump $OUT/udp_$label.dump $extra; wait $cp
    [ -n "$hg" ] && kill $hg 2>/dev/null
    echo "== udp $label"; $OUT/pb compare -truth $OUT/udp_$label.truth -dump $OUT/udp_$label.dump
  done
  kill $ep 2>/dev/null || true
}

build
./testbed.sh up
trap './testbed.sh down' EXIT
case "${1:-all}" in
  accuracy) accuracy ;; resources) resources ;; ecmp) ecmp ;; mtu) mtu ;; loss) loss ;; udp) udp ;;
  all) accuracy | tee $OUT/accuracy.txt; resources | tee $OUT/resources.txt; ecmp | tee $OUT/ecmp.txt; mtu | tee $OUT/mtu.txt; loss | tee $OUT/loss.txt; udp | tee $OUT/udp.txt ;;
  *) echo "usage: $0 all|accuracy|resources|ecmp|mtu|loss|udp"; exit 2 ;;
esac

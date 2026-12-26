#!/bin/bash
# Play Knowledge is Power or That's You! with phones as controllers.
#
#   bash play.sh                             asks which game, up to 6 players
#   bash play.sh thats-you                   starts That's You!
#   bash play.sh knowledge-is-power 1        one player, no password needed
#   bash play.sh thats-you 4 192.168.0.50    4 players, console IP given by hand
#   LOG=1 bash play.sh thats-you             also writes last-game.log, to find problems
#
# The console allows one player per network address, so this script borrows one
# spare address per extra player. Only those ifconfig commands use your password.
# The game relay itself runs as you, without access to files or other programs.
set -u
cd -P "$(dirname "$0")" || exit 1 # -P: Node only gets access to the real path

fail() { echo "$*" >&2; exit 1; }
[[ "$(/usr/bin/uname)" == Darwin ]] || fail "This script is for macOS. See the README for one phone on Windows or Linux."

GAME="${1:-}"
if [[ -z "$GAME" ]]; then
  echo "Which game?"
  echo "  1) Knowledge is Power (or Decades)"
  echo "  2) That's You!"
  read -r -p "Type 1 or 2 and press Enter: " GAME || exit 1
fi
case "$GAME" in
  1 | kip | knowledge-is-power) GAME=knowledge-is-power ;;
  2 | thats-you) GAME=thats-you ;;
  *) fail "Unknown game '$GAME'. Use knowledge-is-power or thats-you." ;;
esac

PLAYERS="${2:-6}"
CONSOLE="${3:-}"
[[ "$PLAYERS" =~ ^[1-6]$ ]] || fail "Players must be 1 to 6."
[[ -z "$CONSOLE" || "$CONSOLE" =~ ^[0-9]+(\.[0-9]+){3}$ ]] || fail "Console must be an IP address."
RELAY="$PWD/dist/$GAME.mjs"
[[ -f "$RELAY" ]] || fail "dist/$GAME.mjs is missing. Download the project again, or run: node build.mjs"
NODE="$(command -v node)" || fail "Node.js is not installed. Get it from https://nodejs.org and open a new Terminal window."
NODEHELP="$("$NODE" --help)"
[[ "$NODEHELP" == *"--permission"* ]] || fail "Node.js $("$NODE" -v) is too old. Install the current version from https://nodejs.org."

IFACE="$(/sbin/route -n get default 2>/dev/null | /usr/bin/awk '/interface:/{print $2}')"
MYIP="$(/usr/sbin/ipconfig getifaddr "$IFACE" 2>/dev/null)"
[[ "$IFACE" =~ ^en[0-9]+$ && -n "$MYIP" ]] || fail "No Wi-Fi/Ethernet connection found (turn off any VPN)."

if /usr/bin/pgrep -f '^[^ ]*node .*(kip-relay|knowledge-is-power|thats-you)[.]mjs' >/dev/null; then
  fail "Another game script is still running. Press Ctrl+C in its window first, then run this again."
fi

FREE=()
if (( PLAYERS > 1 )); then
  MASK="$(/usr/sbin/ipconfig getoption "$IFACE" subnet_mask 2>/dev/null)"
  [[ -z "$MASK" || "$MASK" == 255.255.255.0 ]] || fail "Unusual network mask $MASK: only 1 player is supported (bash play.sh $GAME 1)."
  echo "Looking for $((PLAYERS - 1)) unused addresses on your network..."
  for host in $(/usr/bin/seq 240 200); do
    (( ${#FREE[@]} >= PLAYERS - 1 )) && break
    ip="${MYIP%.*}.$host"
    [[ "$ip" == "$MYIP" || "$ip" == "$CONSOLE" ]] && continue
    /sbin/ping -c 2 -i 0.3 -t 2 "$ip" >/dev/null 2>&1 && continue
    /usr/sbin/arp -n "$ip" 2>/dev/null | /usr/bin/grep -qE 'at ([0-9a-f]{1,2}:){5}' && continue
    FREE+=("$ip")
  done
  (( ${#FREE[@]} == PLAYERS - 1 )) || fail "Found only ${#FREE[@]} unused addresses. Try fewer players."

  echo "Your Mac password is needed to borrow: ${FREE[*]}"
  sudo -v || exit 1
  # Adds the addresses, then waits for this script to end (even if it crashes or
  # the window is closed) and removes them again. A restart also clears them.
  # set -m keeps it off the keyboard, so Ctrl+C reaches the relay.
  set -m
  sudo -n /bin/bash -c '
    trap "" INT HUP TERM
    parent=$1; iface=$2; shift 2
    for ip in "$@"; do /sbin/ifconfig "$iface" inet "$ip" netmask 255.255.255.255 alias; done
    while /bin/kill -0 "$parent" 2>/dev/null; do /bin/sleep 1; done
    for ip in "$@"; do /sbin/ifconfig "$iface" inet "$ip" -alias; done
  ' play-addresses "$$" "$IFACE" "${FREE[@]}" </dev/null &
  set +m
  /bin/sleep 2
  sudo -k # the password is not needed again
  for ip in "${FREE[@]}"; do
    /sbin/ifconfig "$IFACE" | /usr/bin/grep -q "inet $ip " || echo "Warning: could not add $ip, so one player fewer can join."
  done
fi

ARGS=()
(( ${#FREE[@]} )) && ARGS+=(--addresses "$(IFS=,; echo "${FREE[*]}")")
[[ -n "$CONSOLE" ]] && ARGS+=(--console "$CONSOLE")
# Newer Node versions also block networking unless it is allowed explicitly.
NETFLAG=()
[[ "$NODEHELP" == *"--allow-net"* ]] && NETFLAG=(--allow-net)

# Shows the QR code in the browser as soon as the relay runs. It may use a higher port if 8080 is taken.
(
  for _ in $(/usr/bin/seq 30); do
    /bin/sleep 1
    for port in $(/usr/bin/seq 8080 8090); do
      /usr/bin/curl -s -m 1 --noproxy '*' "http://$MYIP:$port/health" 2>/dev/null | /usr/bin/grep -q '"app":"playlink-phones"' || continue
      /usr/bin/open "http://$MYIP:$port/join"
      exit
    done
  done
) </dev/null >/dev/null 2>&1 &

if [[ -n "${LOG:-}" ]]; then
  echo "Writing last-game.log. It holds names and answers: do not share it."
  ARGS+=(--verbose)
  exec > >(trap '' INT; /usr/bin/tee -i last-game.log | /usr/bin/grep --line-buffered -vE '^\[[0-9:]+\] \[[^]]*\] (<|>|unknown packet|ignored)') 2>&1
fi
# exec: the relay takes over this process, so the two always end together.
exec "$NODE" --permission ${NETFLAG[@]+"${NETFLAG[@]}"} --allow-fs-read="$RELAY" "$RELAY" ${ARGS[@]+"${ARGS[@]}"}

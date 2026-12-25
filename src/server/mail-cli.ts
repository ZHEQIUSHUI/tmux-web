/** The `tw` command put on every host, for the agents (and anyone) in a tmux-web session. */
export const TW_SCRIPT = String.raw`#!/usr/bin/env bash
# tmux-web: messages between the agents in tmux-web sessions. Written by tmux-web; changes are overwritten.
usage() {
  cat <<'END'
tw：和 tmux-web 里的其他 agent 会话互相发消息

  tw list                      能联系哪些会话，是否空闲
  tw send <会话名> "内容"        发一条消息（对方在忙也会送到，它做完手头这一步就看到）
  tw send --now <会话名> "内容"  加急：对方在忙也立即插入，不等它这一步做完
  tw ask <会话名> "问题"         提问并等答案（最多约 100 秒；没等到的话，答案之后会作为新消息发给你）
  echo 内容 | tw send <会话名> - 内容较长时从标准输入读

其他设备上的会话写成 设备名/会话名，tw list 里会列出来。
send 的回复会作为新消息出现在你的对话里，不用等待或反复查询。
END
}
no() { echo "tw 只能在 tmux-web 的会话里使用" >&2; exit 2; }
# is this command running in that pane? (its variables can be another session's: Codex runs the
# commands of all its sessions from one background process, started from whichever came first)
inside() {
  local pane p=$$ i
  pane=$(tmux display-message -p -t "$TMUX_PANE" '#{pane_pid}' 2>/dev/null)
  [ -n "$pane" ] || return 1
  for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    [ "$p" = "$pane" ] && return 0
    p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')
    [ "\${p:-0}" -gt 1 ] || return 1
  done
  return 1
}
opt() { tmux show-options -t "$TMUX_PANE" -qv "$1" 2>/dev/null; }
[ $# -gt 0 ] || { usage; exit 0; }
cmd=$1; shift
case "$cmd" in help|-h|--help) usage; exit 0 ;; esac
url=; me=; thread=
if [ -n "\${TMUX:-}" ] && [ -n "\${TMUX_PANE:-}" ] && inside; then
  url=$(opt @tw_url); me=$(opt @tw_session)
else
  # Codex: ask each tmux-web here which session has this conversation
  thread=\${CODEX_THREAD_ID:-\${CODEX_SESSION_ID:-}}
  case "$thread" in ''|*[!0-9a-zA-Z-]*) no ;; esac
  while read -r u t; do
    [ -n "$t" ] || continue
    if curl -s --noproxy '*' -m 15 -K <(printf 'header = "X-TW-Session: %s"\nheader = "X-TW-Thread: %s"\n' "$t" "$thread") "$u/_tw/api/agent/whoami" | grep -q '^ok$'; then url=$u; me=$t; break; fi
  done < <(for s in "\${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)"/*; do [ -S "$s" ] && tmux -S "$s" list-sessions -F '#{@tw_url} #{@tw_session}' 2>/dev/null; done | sort -u -k1,1)
fi
if [ -z "$url" ] || [ -z "$me" ]; then no; fi
call() {
  local path=$1 out code; shift
  # the token goes in through a file descriptor, not the command line others can see
  out=$(curl -sS --noproxy '*' -m 40 -K <(printf 'header = "X-TW-Session: %s"\n' "$me"; [ -z "$thread" ] || printf 'header = "X-TW-Thread: %s"\n' "$thread") -w '\n%{http_code}' "$@" "$url/_tw/api/agent/$path") || { echo "连不上 tmux-web" >&2; exit 1; }
  code=\${out##*$'\n'}; out=\${out%$'\n'*}
  if [ "$code" = 200 ]; then printf '%s\n' "$out"; else printf '%s\n' "$out" >&2; exit 1; fi
}
case "$cmd" in
  list|ls) call sessions ;;
  send|ask)
    now=0; [ "\${1:-}" = --now ] && { now=1; shift; }
    [ $# -gt 0 ] || { usage >&2; exit 2; }
    to=$1; shift
    if [ $# -eq 0 ] || [ "$*" = - ]; then text=$(cat); else text=$*; fi
    if [ "$cmd" = send ]; then
      printf %s "$text" | call send --data-urlencode "to=$to" --data-urlencode "now=$now" --data-urlencode "text@-"
      exit
    fi
    out=$(printf %s "$text" | call send --data-urlencode "to=$to" --data-urlencode "now=$now" --data-urlencode "ask=1" --data-urlencode "text@-") || exit 1
    id=\${out%%$'\n'*}
    for i in 1 2 3 4; do
      # the first line says whether the rest is the answer
      out=$(call "answer/$id?wait=24") || exit 1
      [ "\${out%%$'\n'*}" = answer ] && { printf '%s\n' "\${out#*$'\n'}"; exit 0; }
    done
    printf '%s\n' "\${out#*$'\n'}" ;;
  *) usage >&2; exit 2 ;;
esac
`.replace(/\\\$\{/g, '${');

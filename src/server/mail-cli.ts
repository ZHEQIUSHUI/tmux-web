/** The `tw` command put on every host, for the agents (and anyone) in a tmux-web session. */
export const TW_SCRIPT = String.raw`#!/usr/bin/env bash
# tmux-web: messages between the agents in Banyan sessions. Written by Banyan; changes are overwritten.
usage() {
  cat <<'END'
tw：和 Banyan 里的其他 agent 会话互相发消息与团队协作

  tw list                      能联系哪些会话，是否空闲
  tw send <会话名> "内容"        发一条消息（对方在忙也会送到，它做完手头这一步就看到）
  tw send --now <会话名> "内容"  加急：对方在忙也立即插入，不等它这一步做完
  tw send --replace <会话名> "内容"  用这条代替你之前发给它、还没送到的消息
  tw unsend <会话名>            撤回你发给它、还没送到的消息
  tw ask <会话名> "问题"         提问并等答案（最多约 100 秒；没等到的话，答案之后会作为新消息发给你）
  echo 内容 | tw send <会话名> - 内容较长时从标准输入读

项目团队协作（加入项目后可用；send 和 ask 里可以直接写成员名）：
  tw team                                               查看项目成员、状态与待办数
  tw broadcast [--now] "内容"                           向全员广播（要有这项权限）
  tw report [--title "标题"] "内容"                     向用户发送重要进展汇报（弹窗提醒）
  tw hire [名字] --why 原因 [--role 开发,测试,界面,运维,调研,信息管理,架构,发布] [--duty 职责] [--agent claude|codex|agy]
                                                        增加一名成员，--role 不写就是开发（要有这项权限）
  tw role [成员名] [--add 职责] [--del 职责] [--duty 补充说明]  让成员兼任或不再担任某项职责，设置里会同步（改别人要有增减人员的权限）
  tw dismiss <名称>                                     裁掉自己增加的成员，会话和代码保留，以后可以召回
  tw dismiss <名称> --delete                            连会话一起删掉（已离队的也可以），代码分支和没提交的改动保留
  tw recall <名称>                                      把已离队的成员召回团队；直接 tw send 给它派活也会自动召回
  tw restart <名称>                                     成员的程序已退出时重启它，对话接着来（要能增减人员）
  tw held <名称> [--send|--drop]                        重启前压下的旧消息：查看、全部送出或全部撤回（要能增减人员）
  tw board                                              查看项目看板：概况、每个成员在做什么、任务数
  tw board set [--stage 阶段] [--now 进展] [--next 下一步] [--risk 风险]  更新概况（主联系人）
  tw board set --show 概况,任务,甘特图                  看板显示哪几块、什么顺序，按项目选（主联系人）
  tw board add <名称> <内容>                            自己加一块或更新它，可用 Markdown；tw board del <名称> 拿掉（主联系人）
  tw task list                                          查看项目任务看板
  tw task add <标题> [--to 角色/会话] [--priority high|medium|low] [--desc 说明] [--start 日期 --due 日期]
  tw task update <id> [--status todo|doing|review|blocked|done] [--to 角色/会话] [--start 日期 --due 日期]
  tw task done <id>                                     标记任务完成
  tw info [list]                                        查看项目持久信息库（敏感值默认脱敏）
  tw info get <key>                                     获取指定 key 的完整原文值
  tw info set <key> <value> [--category 类别] [--note 备注] [--secret]
  tw info del <key>                                     删除信息条目
  tw alarm [list]                                       查看定时任务：到时间自动发消息给定好的成员
  tw alarm add <时间> "要做什么" [--to 成员] [--daily|--weekdays|--days 1,3,5]
                                                        时间按本机的钟：07:00、12-31 07:00、+30m、+2h；不写重复就只发一次
  tw alarm add --every <30m|2h> "要做什么" [--to 成员] [--patrol]
                                                        每隔一段时间重复；--patrol 是巡查：有任务在进行（进行中或待验收）才发，附上成员状态和这些任务，可以不写要做什么
  tw alarm add --on-error <成员|any> [--every 30m] "继续" [--to 成员]
                                                        遇到 API 错误时每隔一段时间发一次，直到恢复；不写 --to 就发给出错的成员自己
  tw alarm add --quota <claude|codex|agy> --below|--above <剩余百分比> [--window 5h|week] "要做什么" [--to 成员]
                                                        额度剩得少于（或恢复到）这么多时发一次
  tw alarm add --when <状况> [--value 数值] [--who 成员] "要做什么" [--to 成员]
                                                        idle 空闲分钟、dead 会话退出、blocked 任务受阻、alldone 全部完成、disk 剩余GB、mem 已用%、
                                                        cpu 占用%、gpuidle 显卡空闲分钟、gpufree 空闲显存GB、cputemp gputemp disktemp ddrtemp 温度
  循环的（--daily、--every、--on-error 等）可加 --times 次数，发够就停
  tw alarm del|off|on <编号>                            删掉、停用、启用
  tw doc [list]                                         查看文档看板（给用户看的文档；项目文件夹里的自动列出）
  tw doc add <文件> [--title 标题] [--note 用途]        把文件放上文档看板，或更新它的标题和用途
  tw doc del <文件>                                     从看板拿掉，文件不会删

其他设备上的会话写成 设备名/会话名，tw list 里会列出来。
send 的回复会作为新消息出现在你的对话里，不用等待或反复查询。
END
}
no() { echo "tw 只能在 Banyan 的会话里使用" >&2; exit 2; }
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
  out=$(curl -sS --noproxy '*' -m 40 -K <(printf 'header = "X-TW-Session: %s"\n' "$me"; [ -z "$thread" ] || printf 'header = "X-TW-Thread: %s"\n' "$thread") -w '\n%{http_code}' "$@" "$url/_tw/api/agent/$path") || { echo "连不上 Banyan" >&2; exit 1; }
  code=\${out##*$'\n'}; out=\${out%$'\n'*}
  if [ "$code" = 200 ]; then printf '%s\n' "$out"; else printf '%s\n' "$out" >&2; exit 1; fi
}
case "$cmd" in
  list|ls) call sessions ;;
  team) call team ;;
  broadcast)
    now=0; [ "\${1:-}" = --now ] && { now=1; shift; }
    if [ $# -eq 0 ] || [ "$*" = - ]; then text=$(cat); else text=$*; fi
    printf %s "$text" | call broadcast --data-urlencode "now=$now" --data-urlencode "text@-" ;;
  hire)
    title=; duty=; why=; agent=; role=
    while [ $# -gt 0 ]; do
      case "$1" in
        --role) [ $# -ge 2 ] || { usage >&2; exit 2; }; role=$2; shift 2 ;;
        --role=*) role=\${1#--role=}; shift ;;
        --duty) [ $# -ge 2 ] || { usage >&2; exit 2; }; duty=$2; shift 2 ;;
        --duty=*) duty=\${1#--duty=}; shift ;;
        --why) [ $# -ge 2 ] || { usage >&2; exit 2; }; why=$2; shift 2 ;;
        --why=*) why=\${1#--why=}; shift ;;
        --agent) [ $# -ge 2 ] || { usage >&2; exit 2; }; agent=$2; shift 2 ;;
        --agent=*) agent=\${1#--agent=}; shift ;;
        -*) usage >&2; exit 2 ;;
        *) title="\${title:+$title }$1"; shift ;;
      esac
    done
    call hire --data-urlencode "title=$title" --data-urlencode "duty=$duty" --data-urlencode "why=$why" --data-urlencode "agent=$agent" --data-urlencode "role=$role" ;;
  role)
    title=; duty=; add=; del=
    while [ $# -gt 0 ]; do
      case "$1" in
        --add|--del|--duty) [ $# -ge 2 ] || { usage >&2; exit 2; }; printf -v "\${1#--}" %s "$2"; shift 2 ;;
        --add=*|--del=*|--duty=*) k=\${1%%=*}; printf -v "\${k#--}" %s "\${1#*=}"; shift ;;
        -*) usage >&2; exit 2 ;;
        *) title="\${title:+$title }$1"; shift ;;
      esac
    done
    call role --data-urlencode "member=$title" --data-urlencode "add=$add" --data-urlencode "del=$del" --data-urlencode "duty=$duty" ;;
  dismiss)
    [ $# -ge 1 ] || { usage >&2; exit 2; }
    gone=0; name=
    for a in "$@"; do if [ "$a" = --delete ]; then gone=1; else name="\${name:+$name }$a"; fi; done
    call dismiss --data-urlencode "member=$name" --data-urlencode "delete=$gone" ;;
  recall)
    [ $# -ge 1 ] || { usage >&2; exit 2; }
    call recall --data-urlencode "member=$*" ;;
  restart)
    [ $# -ge 1 ] || { usage >&2; exit 2; }
    call restart --data-urlencode "member=$*" ;;
  held)
    act=; name=
    for a in "$@"; do case "$a" in --send) act=send ;; --drop) act=drop ;; -*) usage >&2; exit 2 ;; *) name="\${name:+$name }$a" ;; esac; done
    [ -n "$name" ] || { usage >&2; exit 2; }
    call held --data-urlencode "member=$name" --data-urlencode "action=$act" ;;
  report)
    title=
    while [ $# -gt 0 ]; do
      case "$1" in
        --title|-t) [ $# -ge 2 ] || { usage >&2; exit 2; }; title=$2; shift 2 ;;
        --title=*) title=\${1#--title=}; shift ;;
        --) shift; break ;;
        *) break ;;
      esac
    done
    if [ $# -eq 0 ] || [ "$*" = - ]; then text=$(cat); else text=$*; fi
    printf %s "$text" | call report --data-urlencode "title=$title" --data-urlencode "text@-" ;;
  board)
    if [ "\${1:-}" = set ]; then
      shift; show=; aim=; stage=; now=; next=; risk=
      while [ $# -gt 0 ]; do
        case "$1" in
          --show|--aim|--stage|--now|--next|--risk) [ $# -ge 2 ] || { usage >&2; exit 2; }; printf -v "\${1#--}" %s "$2"; shift 2 ;;
          --show=*|--aim=*|--stage=*|--now=*|--next=*|--risk=*) k=\${1%%=*}; printf -v "\${k#--}" %s "\${1#*=}"; shift ;;
          *) usage >&2; exit 2 ;;
        esac
      done
      call board --data-urlencode "action=set" --data-urlencode "show=$show" --data-urlencode "aim=$aim" --data-urlencode "stage=$stage" --data-urlencode "now=$now" --data-urlencode "next=$next" --data-urlencode "risk=$risk"
    elif [ "\${1:-}" = add ]; then
      [ $# -ge 2 ] || { usage >&2; exit 2; }
      name=$2; shift 2
      if [ $# -eq 0 ] || [ "$*" = - ]; then text=$(cat); else text=$*; fi
      printf %s "$text" | call board --data-urlencode "action=add" --data-urlencode "name=$name" --data-urlencode "text@-"
    elif [ "\${1:-}" = del ]; then
      [ $# -ge 2 ] || { usage >&2; exit 2; }
      shift; call board --data-urlencode "action=del" --data-urlencode "name=$*"
    else call board --data-urlencode "action=show"; fi ;;
  task|tasks)
    sub=\${1:-list}; [ $# -gt 0 ] && shift
    case "$sub" in
      list|ls) call tasks ;;
      done)
        [ $# -ge 1 ] || { usage >&2; exit 2; }
        id=$1; shift
        call tasks --data-urlencode "action=done" --data-urlencode "id=$id" ;;
      add)
        title=; to=; priority=; desc=; branch=; status=; start=; due=
        while [ $# -gt 0 ]; do
          case "$1" in
            --to) [ $# -ge 2 ] || { usage >&2; exit 2; }; to=$2; shift 2 ;;
            --to=*) to=\${1#--to=}; shift ;;
            --priority|-p) [ $# -ge 2 ] || { usage >&2; exit 2; }; priority=$2; shift 2 ;;
            --priority=*) priority=\${1#--priority=}; shift ;;
            --desc|-d) [ $# -ge 2 ] || { usage >&2; exit 2; }; desc=$2; shift 2 ;;
            --desc=*) desc=\${1#--desc=}; shift ;;
            --branch|-b) [ $# -ge 2 ] || { usage >&2; exit 2; }; branch=$2; shift 2 ;;
            --branch=*) branch=\${1#--branch=}; shift ;;
            --status|-s) [ $# -ge 2 ] || { usage >&2; exit 2; }; status=$2; shift 2 ;;
            --status=*) status=\${1#--status=}; shift ;;
            --start) [ $# -ge 2 ] || { usage >&2; exit 2; }; start=$2; shift 2 ;;
            --start=*) start=\${1#--start=}; shift ;;
            --due) [ $# -ge 2 ] || { usage >&2; exit 2; }; due=$2; shift 2 ;;
            --due=*) due=\${1#--due=}; shift ;;
            --) shift; title="\${title:+$title }$*"; break ;;
            *) title="\${title:+$title }$1"; shift ;;
          esac
        done
        [ -n "$title" ] || { usage >&2; exit 2; }
        call tasks --data-urlencode "action=add" --data-urlencode "title=$title" --data-urlencode "to=$to" --data-urlencode "priority=$priority" --data-urlencode "desc=$desc" --data-urlencode "branch=$branch" --data-urlencode "status=$status" --data-urlencode "start=$start" --data-urlencode "due=$due" ;;
      update)
        [ $# -ge 1 ] || { usage >&2; exit 2; }
        id=$1; shift
        title=; to=; priority=; desc=; branch=; status=; start=; due=
        while [ $# -gt 0 ]; do
          case "$1" in
            --to) [ $# -ge 2 ] || { usage >&2; exit 2; }; to=$2; shift 2 ;;
            --to=*) to=\${1#--to=}; shift ;;
            --priority|-p) [ $# -ge 2 ] || { usage >&2; exit 2; }; priority=$2; shift 2 ;;
            --priority=*) priority=\${1#--priority=}; shift ;;
            --desc|-d) [ $# -ge 2 ] || { usage >&2; exit 2; }; desc=$2; shift 2 ;;
            --desc=*) desc=\${1#--desc=}; shift ;;
            --branch|-b) [ $# -ge 2 ] || { usage >&2; exit 2; }; branch=$2; shift 2 ;;
            --branch=*) branch=\${1#--branch=}; shift ;;
            --status|-s) [ $# -ge 2 ] || { usage >&2; exit 2; }; status=$2; shift 2 ;;
            --status=*) status=\${1#--status=}; shift ;;
            --start) [ $# -ge 2 ] || { usage >&2; exit 2; }; start=$2; shift 2 ;;
            --start=*) start=\${1#--start=}; shift ;;
            --due) [ $# -ge 2 ] || { usage >&2; exit 2; }; due=$2; shift 2 ;;
            --due=*) due=\${1#--due=}; shift ;;
            --title|-t) [ $# -ge 2 ] || { usage >&2; exit 2; }; title=$2; shift 2 ;;
            --title=*) title=\${1#--title=}; shift ;;
            *) usage >&2; exit 2 ;;
          esac
        done
        call tasks --data-urlencode "action=update" --data-urlencode "id=$id" --data-urlencode "title=$title" --data-urlencode "to=$to" --data-urlencode "priority=$priority" --data-urlencode "desc=$desc" --data-urlencode "branch=$branch" --data-urlencode "status=$status" --data-urlencode "start=$start" --data-urlencode "due=$due" ;;
      *) usage >&2; exit 2 ;;
    esac ;;
  info|kv)
    sub=\${1:-list}; [ $# -gt 0 ] && shift
    case "$sub" in
      list|ls) call info ;;
      get)
        [ $# -ge 1 ] || { usage >&2; exit 2; }
        key=$1; shift
        call info --data-urlencode "action=get" --data-urlencode "key=$key" ;;
      del|delete|rm)
        [ $# -ge 1 ] || { usage >&2; exit 2; }
        key=$1; shift
        call info --data-urlencode "action=del" --data-urlencode "key=$key" ;;
      set)
        [ $# -ge 1 ] || { usage >&2; exit 2; }
        key=$1; shift
        val=; has_val=0; catg=; note=; secret=0
        while [ $# -gt 0 ]; do
          case "$1" in
            --category|-c) [ $# -ge 2 ] || { usage >&2; exit 2; }; catg=$2; shift 2 ;;
            --category=*) catg=\${1#--category=}; shift ;;
            --note|-n) [ $# -ge 2 ] || { usage >&2; exit 2; }; note=$2; shift 2 ;;
            --note=*) note=\${1#--note=}; shift ;;
            --secret|--sensitive) secret=1; shift ;;
            --) shift; val="\${val:+$val }$*"; has_val=1; break ;;
            *) val="\${val:+$val }$1"; has_val=1; shift ;;
          esac
        done
        if [ "$has_val" = 0 ] || [ "$val" = - ]; then val=$(cat); fi
        printf %s "$val" | call info --data-urlencode "action=set" --data-urlencode "key=$key" --data-urlencode "category=$catg" --data-urlencode "note=$note" --data-urlencode "secret=$secret" --data-urlencode "value@-" ;;
      *) usage >&2; exit 2 ;;
    esac ;;
  alarm|alarms)
    sub=\${1:-list}; [ $# -gt 0 ] && shift
    case "$sub" in
      list|ls) call alarm --data-urlencode "action=list" ;;
      add|set)
        when=; text=; to=; days=; every=; patrol=; onerr=; quota=; below=; above=; win=; what=; value=; who=; times=
        while [ $# -gt 0 ]; do
          case "$1" in
            --to|--days) [ $# -ge 2 ] || { usage >&2; exit 2; }; [ "$1" = --to ] && to=$2 || days=$2; shift 2 ;;
            --to=*) to=\${1#--to=}; shift ;;
            --days=*) days=\${1#--days=}; shift ;;
            --every) [ $# -ge 2 ] || { usage >&2; exit 2; }; every=$2; shift 2 ;;
            --every=*) every=\${1#--every=}; shift ;;
            --patrol) patrol=1; shift ;;
            --on-error|--quota|--below|--above|--window|--when|--value|--who|--times)
              [ $# -ge 2 ] || { usage >&2; exit 2; }
              case "$1" in --on-error) onerr=$2 ;; --quota) quota=$2 ;; --below) below=$2 ;; --above) above=$2 ;; --window) win=$2 ;; --when) what=$2 ;; --value) value=$2 ;; --who) who=$2 ;; --times) times=$2 ;; esac; shift 2 ;;
            --daily) days=daily; shift ;;
            --weekdays) days=weekdays; shift ;;
            --once) days=; shift ;;
            --*) echo "没有 $1 这个选项" >&2; exit 2 ;;
            *) if [ -z "$when" ]; then when=$1; else text="$text\${text:+ }$1"; fi; shift ;;
          esac
        done
        # no time of day then: all of it is what to do
        if [ -n "$every$onerr$quota$what" ]; then text="$when\${text:+ }$text"; when=; fi
        # a date and its time without quotes around them
        case "$when" in *:*|+*) ;; *) case "$text" in [0-9]*:[0-9][0-9]\ *) when="$when \${text%% *}"; text=\${text#* } ;; esac ;; esac
        [ -n "$when$every$onerr$quota$what" ] || { usage >&2; exit 2; }
        if [ "$text" = - ]; then text=$(cat); fi
        call alarm --data-urlencode "action=add" --data-urlencode "when=$when" --data-urlencode "days=$days" --data-urlencode "every=$every" --data-urlencode "patrol=$patrol" --data-urlencode "onError=$onerr" --data-urlencode "quota=$quota" --data-urlencode "below=$below" --data-urlencode "above=$above" --data-urlencode "window=$win" --data-urlencode "what=$what" --data-urlencode "value=$value" --data-urlencode "who=$who" --data-urlencode "times=$times" --data-urlencode "to=$to" --data-urlencode "text=$text" ;;
      del|rm|off|on)
        [ "$sub" = rm ] && sub=del
        [ $# -eq 1 ] || { usage >&2; exit 2; }
        call alarm --data-urlencode "action=$sub" --data-urlencode "id=$1" ;;
      *) usage >&2; exit 2 ;;
    esac ;;
  doc|docs)
    sub=\${1:-list}; [ $# -gt 0 ] && shift
    case "$sub" in
      list|ls) call doc --data-urlencode "action=list" ;;
      add|del|rm)
        [ "$sub" = rm ] && sub=del
        file=; title=; note=
        while [ $# -gt 0 ]; do
          case "$1" in
            --title) [ $# -ge 2 ] || { usage >&2; exit 2; }; title=$2; shift 2 ;;
            --title=*) title=\${1#--title=}; shift ;;
            --note) [ $# -ge 2 ] || { usage >&2; exit 2; }; note=$2; shift 2 ;;
            --note=*) note=\${1#--note=}; shift ;;
            *) [ -z "$file" ] || { echo "一次只能放一个文件，路径有空格请加引号" >&2; exit 2; }; file=$1; shift ;;
          esac
        done
        [ -n "$file" ] || { usage >&2; exit 2; }
        # from the folder the command runs in; one that is gone can still be taken off by its name
        if [ -f "$file" ]; then file=$(cd "$(dirname -- "$file")" && pwd)/$(basename -- "$file"); fi
        call doc --data-urlencode "action=$sub" --data-urlencode "path=$file" --data-urlencode "title=$title" --data-urlencode "note=$note" ;;
      *) usage >&2; exit 2 ;;
    esac ;;
  unsend)
    [ $# -ge 1 ] || { usage >&2; exit 2; }
    call unsend --data-urlencode "to=$*" ;;
  send|ask)
    now=0; rep=0
    while :; do case "\${1:-}" in --now) now=1; shift ;; --replace) rep=1; shift ;; *) break ;; esac; done
    [ $# -gt 0 ] || { usage >&2; exit 2; }
    to=$1; shift
    if [ $# -eq 0 ] || [ "$*" = - ]; then text=$(cat); else text=$*; fi
    if [ "$cmd" = send ]; then
      printf %s "$text" | call send --data-urlencode "to=$to" --data-urlencode "now=$now" --data-urlencode "replace=$rep" --data-urlencode "text@-"
      exit
    fi
    out=$(printf %s "$text" | call send --data-urlencode "to=$to" --data-urlencode "now=$now" --data-urlencode "replace=$rep" --data-urlencode "ask=1" --data-urlencode "text@-") || exit 1
    id=\${out%%$'\n'*}
    # it can't be asked just now: say so instead of waiting
    case "$id" in *' blocked') printf '%s\n' "\${out#*$'\n'}" '答案会作为新消息发给你，不用等。'; exit 0 ;; esac
    for i in 1 2 3 4; do
      # the first line says whether the rest is the answer
      out=$(call "answer/$id?wait=24") || exit 1
      [ "\${out%%$'\n'*}" = answer ] && { printf '%s\n' "\${out#*$'\n'}"; exit 0; }
    done
    printf '%s\n' "\${out#*$'\n'}" ;;
  *) usage >&2; exit 2 ;;
esac
`.replace(/\\\$\{/g, '${');

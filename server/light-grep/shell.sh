# Light grep for the shell of one agent command. bash and zsh read this file before the command, and
# the command itself stays as the agent wrote it. grep, rg and git become functions that run the real
# program (or the function the harness had put there) and pass its output through filter.mjs.
# Anything unusual leaves the real program alone.
#
# The functions run among the command's own variables. So each variable here has a prefix, and where a
# command has made one of these read-only, `local` fails and the real program runs.

# Reads the arguments as the program does. `places` gets the places of light grep's own `--full`.
# `real` is set when no line of the output can be summarized, or when that is not certain: then the program
# runs as if light grep was not there. The lists are from the manuals: `plain` options keep the shape of
# the output (the same ones as in arguments.mjs), `shaping` ones take no value and change it, and
# `values` take the rest of the word or the next one. After an unknown option, `--full` can be its value.
__light_grep_read() {
  if ! local __light_grep_tool=$1 __light_grep_word= __light_grep_rest= __light_grep_letter= __light_grep_skip= __light_grep_ended= \
    __light_grep_unknown= __light_grep_folder= __light_grep_index=0 __light_grep_pattern= __light_grep_recursive= \
    __light_grep_operands=0 __light_grep_first= __light_grep_others= __light_grep_kind= __light_grep_plain= __light_grep_shaping= \
    __light_grep_values= __light_grep_long_plain= __light_grep_long_shaping= __light_grep_long_values= 2>/dev/null; then
    __light_grep_real=1
    return 0
  fi
  shift
  case "$__light_grep_tool" in
    grep)
      __light_grep_plain=EFGPivwxynHrRsabIU __light_grep_shaping=clLqohzZTuVSpX __light_grep_values=efmABCdD
      # In Claude Code's own grep, these three take a value.
      [ -n "${__light_grep_ugrep-}" ] || __light_grep_shaping="${__light_grep_shaping}JMO"
      __light_grep_long_plain="extended-regexp fixed-strings basic-regexp perl-regexp ignore-case no-ignore-case invert-match \
word-regexp line-regexp line-number with-filename recursive dereference-recursive no-messages text byte-offset \
binary line-buffered color colour"
      __light_grep_long_shaping="count files-with-matches files-without-match quiet silent only-matching null null-data initial-tab help version"
      __light_grep_long_values="regexp file max-count after-context before-context include exclude exclude-dir exclude-from \
directories devices binary-files"
      if [ -n "${GREP_OPTIONS-}" ]; then __light_grep_real=1; fi
      ;;
    rg)
      __light_grep_plain=iSsFwxvnNHuaLzPUb. __light_grep_shaping=0IVchlopq __light_grep_values=efgtTmABCMrjEd
      __light_grep_long_plain="ignore-case smart-case case-sensitive fixed-strings word-regexp line-regexp invert-match line-number \
no-line-number with-filename hidden no-hidden no-ignore no-ignore-vcs no-ignore-parent no-ignore-dot no-ignore-global \
no-ignore-exclude no-ignore-files unrestricted text follow no-follow search-zip pcre2 multiline multiline-dotall \
no-heading column byte-offset trim no-messages no-config mmap no-mmap crlf one-file-system glob-case-insensitive \
max-columns-preview vimgrep line-buffered block-buffered"
      __light_grep_long_shaping="auto-hybrid-regex binary count count-matches debug files files-with-matches files-without-match \
heading help ignore-file-case-insensitive include-zero json null null-data only-matching passthru passthrough \
pcre2-version pretty quiet sort-files stats stop-on-nonmatch trace type-list version"
      __light_grep_long_values="regexp file glob iglob type type-not type-add type-clear max-count after-context before-context \
context max-columns replace threads encoding max-depth maxdepth max-filesize sort sortr engine ignore-file \
dfa-size-limit regex-size-limit color colors context-separator field-context-separator field-match-separator \
generate hostname-bin hyperlink-format path-separator pre pre-glob"
      ;;
    git)
      __light_grep_plain=aIiwvEGFPnHrWp __light_grep_shaping=hlLzocq __light_grep_values=efmABC
      __light_grep_long_plain="cached no-index untracked exclude-standard no-exclude-standard text ignore-case word-regexp \
invert-match extended-regexp basic-regexp fixed-strings perl-regexp line-number column show-function \
function-context recursive no-recursive textconv no-textconv recurse-submodules all-match and or not no-color"
      __light_grep_long_shaping="index full-name files-with-matches name-only files-without-match open-files-in-pager null \
only-matching count color break heading quiet"
      __light_grep_long_values="max-depth threads after-context before-context context max-count"
      while [ "$#" -gt 0 ]; do
        __light_grep_word=$1
        shift
        __light_grep_index=$((__light_grep_index + 1))
        if [ -n "$__light_grep_skip" ]; then
          __light_grep_skip=
          continue
        fi
        case "$__light_grep_word" in
          grep) break ;;
          -C | -c | --git-dir | --work-tree | --namespace) __light_grep_skip=1 __light_grep_folder=1 ;;
          --no-pager) ;;
          -*) __light_grep_folder=1 ;;
          *)
            # Another command of git.
            __light_grep_real=1
            return 0
            ;;
        esac
      done
      ;;
  esac
  for __light_grep_word in "$@"; do
    __light_grep_index=$((__light_grep_index + 1))
    # Whoever it is for, it was written to see the real output.
    if [ "$__light_grep_word" = --full ]; then __light_grep_real=1; fi
    if [ -n "$__light_grep_skip" ]; then
      __light_grep_skip=
      continue
    fi
    if [ -z "$__light_grep_ended" ]; then
      case "$__light_grep_word" in
        --)
          __light_grep_ended=1
          continue
          ;;
        --full)
          if [ -z "$__light_grep_unknown" ]; then __light_grep_places="$__light_grep_places $__light_grep_index"; fi
          __light_grep_unknown=
          continue
          ;;
        --*=*)
          __light_grep_unknown=
          case "$__light_grep_word" in
            --regexp=* | --file=*) __light_grep_pattern=1 ;;
            --directories=*) __light_grep_recursive=1 ;;
          esac
          continue
          ;;
        --*)
          __light_grep_unknown=
          __light_grep_rest=${__light_grep_word#--}
          case " $__light_grep_long_values " in
            *" $__light_grep_rest "*)
              __light_grep_skip=1
              case "$__light_grep_rest" in
                regexp | file) __light_grep_pattern=1 ;;
                directories) __light_grep_recursive=1 ;;
              esac
              continue
              ;;
          esac
          case " $__light_grep_long_plain " in
            *" $__light_grep_rest "*)
              case "$__light_grep_rest" in *recursive) __light_grep_recursive=1 ;; esac
              continue
              ;;
          esac
          __light_grep_real=1
          case " $__light_grep_long_shaping no-${__light_grep_rest#no-} " in
            *" $__light_grep_rest "*) ;;
            *) __light_grep_unknown=1 ;;
          esac
          continue
          ;;
        -?*)
          __light_grep_unknown=
          __light_grep_rest=${__light_grep_word#-}
          # -3 is the number of lines around a match, but not for rg.
          case "$__light_grep_rest" in
            *[!0-9]*) ;;
            *) if [ "$__light_grep_tool" != rg ]; then continue; fi ;;
          esac
          while [ -n "$__light_grep_rest" ]; do
            __light_grep_letter=${__light_grep_rest%"${__light_grep_rest#?}"}
            __light_grep_rest=${__light_grep_rest#?}
            case "$__light_grep_tool$__light_grep_letter" in
              grep[rR]) __light_grep_recursive=1 ;;
              grepd) __light_grep_recursive=1 ;;
              gitO)
                # A pager can only be in the same word.
                __light_grep_real=1
                break
                ;;
            esac
            case "$__light_grep_values" in
              *"$__light_grep_letter"*)
                case "$__light_grep_letter" in [ef]) __light_grep_pattern=1 ;; esac
                [ -n "$__light_grep_rest" ] || __light_grep_skip=1
                break
                ;;
            esac
            case "$__light_grep_plain" in *"$__light_grep_letter"*) continue ;; esac
            __light_grep_real=1
            case "$__light_grep_shaping" in *"$__light_grep_letter"*) continue ;; esac
            __light_grep_unknown=1
            break
          done
          continue
          ;;
      esac
    fi
    __light_grep_unknown=
    # A path, or the pattern when it is the first and no option gives one. `maybe`: Markdown can be in it.
    __light_grep_operands=$((__light_grep_operands + 1))
    __light_grep_kind=
    case "$__light_grep_word" in
      -) __light_grep_kind=stdin ;;
      *.[mM][dD] | *.[mM][aA][rR][kK][dD][oO][wW][nN]) __light_grep_kind=maybe ;;
      *)
        if [ -n "$__light_grep_real" ] || [ "$__light_grep_others" = maybe ]; then
          :
        elif [ "$__light_grep_tool" = git ]; then
          # It can be a commit or a pattern for paths too.
          if [ -n "$__light_grep_folder" ] || [ ! -f "$__light_grep_word" ]; then __light_grep_kind=maybe; fi
        elif [ -d "$__light_grep_word" ]; then
          __light_grep_kind=maybe
        fi
        ;;
    esac
    if [ "$__light_grep_operands" = 1 ]; then
      __light_grep_first=$__light_grep_kind
    elif [ -n "$__light_grep_kind" ] && [ "$__light_grep_others" != stdin ]; then
      __light_grep_others=$__light_grep_kind
    fi
  done
  if [ -n "$__light_grep_real" ]; then return 0; fi
  if [ -z "$__light_grep_pattern" ]; then
    __light_grep_operands=$((__light_grep_operands - 1))
  elif [ -n "$__light_grep_first" ] && [ "$__light_grep_others" != stdin ]; then
    __light_grep_others=$__light_grep_first
  fi
  if [ "$__light_grep_operands" -gt 0 ]; then
    if [ "$__light_grep_others" != maybe ]; then __light_grep_real=1; fi
  elif [ "$__light_grep_tool" = grep ]; then
    if [ -z "$__light_grep_recursive" ]; then __light_grep_real=1; fi
  elif [ "$__light_grep_tool" = rg ]; then
    # It reads what is waiting there.
    case "$(__light_grep_look)" in '' | Fifo* | Regular* | Socket*) __light_grep_real=1 ;; esac
  fi
  return 0
}

# The kind, the device and the number of what is open on standard input. macOS has one /dev/fd for all
# processes: while another one looks at the same number there, the kind is wrong or there is none. Its
# stat asks for the descriptor itself. Elsewhere, /dev/fd belongs to the process.
__light_grep_look() {
  local __light_grep_kind= __light_grep_id= 2>/dev/null || return 0
  case "${OSTYPE-}" in
    darwin*)
      __light_grep_id=$(/usr/bin/stat -f '%HT %d:%i' 2>/dev/null) || __light_grep_id=
      __light_grep_kind="${__light_grep_id% *} "
      __light_grep_id=${__light_grep_id##* }
      ;;
    *)
      if [ -p /dev/fd/0 ]; then
        __light_grep_kind='Fifo '
      elif [ -f /dev/fd/0 ]; then
        __light_grep_kind='Regular '
      elif [ -S /dev/fd/0 ]; then
        __light_grep_kind='Socket '
      fi
      __light_grep_id=$(command stat -L -c %d:%i /dev/fd/0 2>/dev/null) || __light_grep_id=
      ;;
  esac
  # Half an answer would fit every pipe or file, so there is a whole one or none.
  case "$__light_grep_id" in
    *[!0-9:]* | *:*:*) ;;
    [0-9]*:[0-9]*) printf '%s%s\n' "$__light_grep_kind" "$__light_grep_id" ;;
  esac
}

__light_grep_run() {
  if ! local __light_grep_tool=$1 __light_grep_traced= __light_grep_places= __light_grep_real= __light_grep_word= __light_grep_count= \
    __light_grep_index=0 __light_grep_seen= __light_grep_situation= __light_grep_result= 2>/dev/null; then
    "__light_grep_real_$@"
    return
  fi
  # A trace would show every line of this function.
  case $- in *x*) { set +x; } 2>/dev/null; __light_grep_traced=1 ;; esac
  shift
  __light_grep_read "$__light_grep_tool" "$@"
  case "${__light_grep_own-}" in *" $__light_grep_tool "*) __light_grep_real=1 ;; esac
  if [ -n "$__light_grep_places" ]; then
    __light_grep_count=$#
    while [ "$__light_grep_index" -lt "$__light_grep_count" ]; do
      __light_grep_index=$((__light_grep_index + 1))
      __light_grep_word=$1
      shift
      case "$__light_grep_places " in *" $__light_grep_index "*) ;; *) set -- "$@" "$__light_grep_word" ;; esac
    done
  fi
  if [ -n "$__light_grep_traced" ]; then
    set -x
    "__light_grep_real_$__light_grep_tool" "$@"
    return
  fi
  # A terminal gets another format, and a very long argument list may not fit twice.
  # 8 and 9 are used below, so a command that has opened one itself keeps it.
  if [ -n "$__light_grep_real" ] || [ -z "${__light_grep_out-}" ] || [ "$#" -gt 5000 ] || [ -t 1 ] || { true <&8 || true <&9; } 2>/dev/null; then
    "__light_grep_real_$__light_grep_tool" "$@"
    return
  fi
  { __light_grep_seen=$(__light_grep_look); } <&1
  if [ "$__light_grep_seen" != "$__light_grep_out" ]; then
    # Not the agent's output. It is a file, a variable, or a pipe that may end in head.
    case "${__light_grep_command:+$__light_grep_seen}" in
      Fifo*) ;;
      *)
        "__light_grep_real_$__light_grep_tool" "$@"
        return
        ;;
    esac
    # In a function or a file that the command reads, another pipe can come before that head. This
    # function and the one that called it are the only two otherwise.
    __light_grep_count=0
    if [ -n "${ZSH_VERSION-}" ]; then
      for __light_grep_word in "${funcstack[@]}"; do
        [ "$__light_grep_word" = '(eval)' ] || __light_grep_count=$((__light_grep_count + 1))
      done
    else
      for __light_grep_word in "${FUNCNAME[@]-}"; do __light_grep_count=$((__light_grep_count + 1)); done
    fi
    if [ "$__light_grep_count" != 2 ]; then
      "__light_grep_real_$__light_grep_tool" "$@"
      return
    fi
    __light_grep_situation=pipe
  fi
  # The search reports its exit code on 8; the filter prints on 9, and reports a stop on 8.
  # With `| head` and pipefail the code can be 0 where the search alone ends by SIGPIPE (141).
  {
    __light_grep_result=$(
      {
        {
          if "__light_grep_real_$__light_grep_tool" "$@" 8>&- 9>&-; then __light_grep_word=0; else __light_grep_word=$?; fi
          printf '%s' "$__light_grep_word" >&8
        } | {
          # Through env, because the command can have made NODE_OPTIONS read-only.
          /usr/bin/env STAFF_LIGHT_GREP_COMMAND="${__light_grep_command-}" ELECTRON_RUN_AS_NODE=1 NODE_OPTIONS= \
            "$STAFF_LIGHT_GREP_NODE" "$STAFF_LIGHT_GREP_DIR/filter.mjs" "$__light_grep_tool" "$__light_grep_situation" "$@" \
            >&9 2>/dev/null 8>&- 9>&- || {
            # One that cannot start has read nothing, so cat gets everything. One that was stopped may
            # have read a part: that search runs again. So does one where cat is not there either.
            if [ "$?" -gt 128 ]; then
              printf x >&8
            else
              command cat >&9 2>/dev/null 8>&- 9>&- || case "$?" in (126 | 127) printf x >&8 ;; esac
            fi
          }
        }
      } 8>&1
    )
  } 9>&1
  case "$__light_grep_result" in
    *x* | '') "__light_grep_real_$__light_grep_tool" "$@" ;;
    *) return "$__light_grep_result" ;;
  esac
}

# Fails for a program that is not there, which must stay unknown, and for a function that the user made:
# it can change what the search prints, so it stays, or only loses --full.
__light_grep_wrap() {
  local __light_grep_body= 2>/dev/null || return 1
  if typeset -f "$1" >/dev/null 2>&1; then
    __light_grep_body=$(typeset -f "$1")
    # Claude Code's own function, which runs the search that is built into it with the same arguments.
    case "$1:$__light_grep_body" in
      grep:*ARGV0=ugrep*) __light_grep_ugrep=1 ;;
      rg:*ARGV0=rg*) ;;
      *'autoload -X'*) return 1 ;;
      *)
        [ -n "${__light_grep_full-}" ] || return 1
        __light_grep_own="${__light_grep_own-} $1 "
        ;;
    esac
    # Keep it under another name. Only its definition is read again.
    eval "__light_grep_real_$__light_grep_body"
  else
    if [ -n "${ZSH_VERSION-}" ]; then whence -p "$1"; else type -P "$1"; fi >/dev/null 2>&1 || return 1
    eval "__light_grep_real_$1() { command $1 \"\$@\"; }"
  fi
}

# Whether the command's text has this in it.
__light_grep_has() {
  # zsh sets these.
  if [ -n "${ZSH_VERSION-}" ]; then
    local MATCH= MBEGIN= MEND=
    local -a match mbegin mend
  fi
  [[ $__light_grep_command =~ $1 ]]
}

# The function that stands for a program.
__light_grep_define() {
  # bash 3 has no limit on calls inside each other, so it needs no check.
  case "${ZSH_VERSION-}${BASH_VERSION-}" in
    3.*)
      eval "function $1 { __light_grep_run $1 \"\$@\"; }"
      return
      ;;
  esac
  eval "function $1 {
    # A command can allow only a few calls inside each other, and light grep needs some.
    case \"\${FUNCNEST-}\" in
      '' | *[!0-9]* | [5-9]?? | ????*) ;;
      *)
        case \"\${ZSH_VERSION:+\${parameters[FUNCNEST]-}}\" in *readonly*) false ;; *) local FUNCNEST=1000 2>/dev/null ;; esac || {
          command $1 \"\$@\"
          return
        }
        ;;
    esac
    __light_grep_run $1 \"\$@\"
  }"
}

__light_grep_start() {
  # An interactive shell or a script has no command here, and most commands do not search.
  case "${ZSH_EXECUTION_STRING-}${BASH_EXECUTION_STRING-}" in
    *grep* | *rg*) ;;
    *) return 1 ;;
  esac
  [ -z "${__light_grep_out-}" ] || return 1
  # The user's startup file can have given these a value or an attribute.
  unset __light_grep_out __light_grep_command __light_grep_full __light_grep_git __light_grep_own __light_grep_ugrep 2>/dev/null || return 1
  local __light_grep_space='[[:space:]]+' __light_grep_end='([^-[:alnum:]_.]|$)' __light_grep_first= __light_grep_line='
' 2>/dev/null || return 1
  # Where the name of a command stands, and not a word that is searched or printed.
  __light_grep_first="(^|[;&\`$__light_grep_line]|[|][|]|(^|[[:space:]\$<])[(]|(^|[[:space:];&|(])((then|do|if|elif|else|while|until|builtin|[!{])$__light_grep_space|eval${__light_grep_space}[\"']))"
  __light_grep_command="${ZSH_EXECUTION_STRING-}${BASH_EXECUTION_STRING-}"
  # Agents are told to use --full. Where light grep steps aside below, a function still takes it away.
  case "$__light_grep_command" in *--full*) __light_grep_full=1 __light_grep_git=1 ;; esac
  # Any other use of git needs no function.
  if __light_grep_has "(^|[^-[:alnum:]_])git($__light_grep_space-[^|;&]*)?${__light_grep_space}grep$__light_grep_end"; then __light_grep_git=1; fi
  # A command that asks where one of the programs is, by its name or in a variable, must not find a function.
  if __light_grep_has "${__light_grep_first}[[:space:]]*(command$__light_grep_space-[pvV]+|which|type|whence|where)$__light_grep_space([^|;&$__light_grep_line]*[[:space:]\"'])?([\$]|(grep|rg|git)$__light_grep_end)"; then
    # A function has a name but no path, and this test needs the path.
    if __light_grep_has "([[]|test)$__light_grep_space(!$__light_grep_space)?-x$__light_grep_space\"?[\$\`]"; then return 1; fi
    [ -n "${__light_grep_full-}" ]
    return
  fi
  # A command that uses the names of this file, or limits the calls inside each other.
  case "$__light_grep_command" in
    *__light_grep_* | *FUNCNEST*)
      [ -n "${__light_grep_full-}" ]
      return
      ;;
  esac
  if [ ! -x "${STAFF_LIGHT_GREP_NODE-}" ] || [ ! -r "${STAFF_LIGHT_GREP_DIR-}/filter.mjs" ]; then
    [ -n "${__light_grep_full-}" ]
    return
  fi
  # What the agent reads is where this shell prints now; a pipe or a file later on has another number.
  { __light_grep_out=$(__light_grep_look); } <&1
  # Passed on to the filter, so it must fit in an environment variable.
  case "$__light_grep_command" in
    *head*) [ "${#__light_grep_command}" -le 20000 ] || __light_grep_command= ;;
    *) __light_grep_command= ;;
  esac
}

if __light_grep_start; then
  if __light_grep_wrap grep; then __light_grep_define grep; fi
  if __light_grep_wrap rg; then __light_grep_define rg; fi
  if [ -n "${__light_grep_git-}" ] && __light_grep_wrap git; then __light_grep_define git; fi
fi
:

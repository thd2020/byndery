# byndery shell integration for bash (Git Bash on Windows, bash elsewhere).
# Loaded with `bash --init-file <this> -i`. It replays the startup files bash
# would have read as a login shell, then reports prompts, commands and the
# working directory with OSC 133 and OSC 7 so the app can mark commands and
# keep the file tree in step with the shell. prompt.sh beside it supplies the
# default prompt theme.

if [ -n "$BYNDERY_SHELL_LOGIN" ]; then
  unset BYNDERY_SHELL_LOGIN
  [ -r /etc/profile ] && . /etc/profile
  if [ -r ~/.bash_profile ]; then . ~/.bash_profile
  elif [ -r ~/.bash_login ]; then . ~/.bash_login
  elif [ -r ~/.profile ]; then . ~/.profile
  fi
else
  [ -r ~/.bashrc ] && . ~/.bashrc
fi

# Settings > Shell: aliases, environment and PATH (plugins are zsh's).
[ -n "$BYNDERY_MANAGED_SH" ] && [ -r "$BYNDERY_MANAGED_SH" ] && . "$BYNDERY_MANAGED_SH"

if [ -z "$__byndery_loaded" ]; then
  __byndery_loaded=1
  __byndery_in_command=0
  __byndery_in_prompt=0

  # Literal escapes rather than $(...) inside PS1: under MSYS every fork
  # costs tens of milliseconds, and a prompt should not pay for two.
  __byndery_ps1_a=$'\\[\e]133;A\a\\]'
  __byndery_ps1_b=$'\\[\e]133;B\a\\]'

  __byndery_precmd() {
    local status=$?
    __byndery_in_prompt=1
    if [ "$__byndery_in_command" = 1 ]; then
      printf '\e]133;D;%s\a' "$status"
      __byndery_in_command=0
      __byndery_last_status=$status
      if [ -n "$__byndery_t0" ] && [ -n "$EPOCHREALTIME" ]; then
        local t1=$EPOCHREALTIME
        __byndery_last_duration=$(( (10#${t1//[.,]/} - 10#${__byndery_t0//[.,]/}) / 1000 ))
      fi
    else
      # An empty Enter clears the previous command's status and time.
      __byndery_last_status=0
      __byndery_last_duration=
    fi
    if [ "$__byndery_clear_line_bound" = 1 ]; then
      printf '\e]633;P;ClearLine=1\a'
    fi
    if [ "$__byndery_silent_cd_bound" = 1 ]; then
      printf '\e]633;P;SilentCd=1\a'
    fi
    # Git Bash reports $PWD as /c/Users/me or, when started in a Windows
    # folder, as C:/Users/me; either way the URL needs a slash before it.
    case "$PWD" in
      /*) printf '\e]7;file://%s%s\a' "${HOSTNAME:-localhost}" "$PWD" ;;
      *) printf '\e]7;file://%s/%s\a' "${HOSTNAME:-localhost}" "$PWD" ;;
    esac
    return $status
  }

  # Runs last in PROMPT_COMMAND, so a user hook that rebuilds PS1 keeps the marks.
  __byndery_wrap_ps1() {
    __byndery_in_prompt=0
    case "$PS1" in
      *'133;A'*) ;;
      *) PS1="${__byndery_ps1_a}${PS1}${__byndery_ps1_b}" ;;
    esac
  }

  # The DEBUG trap fires before every simple command, including the ones in
  # PROMPT_COMMAND and completion functions, so only the first command of a
  # line the user submitted counts as the start of output.
  # Do not emit OSC 633;E from $BASH_COMMAND: in a Bash DEBUG trap, $BASH_COMMAND
  # only holds the first simple command of pipelines/lists (e.g. `a && b` -> `a`),
  # so letting the terminal scrape between 133;B and 133;C preserves compound lines.
  __byndery_preexec() {
    [ -n "$COMP_LINE" ] && return
    [ -n "${READLINE_LINE+x}" ] && return
    [ "$__byndery_in_command" = 1 ] && return
    [ "$__byndery_in_prompt" = 1 ] && return
    case "$BASH_COMMAND" in __byndery_*) return ;; esac
    __byndery_in_command=1
    __byndery_t0=$EPOCHREALTIME
    printf '\e]133;C\a'
  }

  __byndery_starship_on=0
  case "${BYNDERY_PROMPT_STYLE:-auto}" in
    none|keep|off|0) ;;
    starship)
      if [ -n "$BYNDERY_STARSHIP" ] && [ -x "$BYNDERY_STARSHIP" ]; then
        eval "$("$BYNDERY_STARSHIP" init bash)" && __byndery_starship_on=1
      elif command -v starship >/dev/null 2>&1; then
        eval "$(starship init bash)" && __byndery_starship_on=1
      fi
      ;;
    auto|'')
      case "${PROMPT_COMMAND[*]}" in
        *starship*|*_omp_*|*__vsc_*|*_p9k*) ;;
        *)
          if [ -n "$BYNDERY_STARSHIP" ] && [ -x "$BYNDERY_STARSHIP" ]; then
            eval "$("$BYNDERY_STARSHIP" init bash)" && __byndery_starship_on=1
          fi
          ;;
      esac
      ;;
  esac

  if [ "$__byndery_starship_on" = 0 ] && [ -r "${BASH_SOURCE[0]%/*}/prompt.sh" ]; then
    . "${BASH_SOURCE[0]%/*}/prompt.sh"
  fi
  __byndery_tail=__byndery_wrap_ps1
  [ -n "$__byndery_theme_on" ] && __byndery_tail="__byndery_theme; __byndery_wrap_ps1"

  # Bind Ctrl+Shift+F12 (`\e[24;6~`) to clear the prompt line and Ctrl+Shift+F11
  # (`\e[23;6~`) to switch working directory silently without echoing `cd` or adding history.
  __byndery_clear_line_bound=0
  __byndery_silent_cd_bound=0
  __byndery_cd_pending=0
  __byndery_cd_saved_line=''
  __byndery_cd_saved_point=0

  __byndery_silent_cd_begin() {
    __byndery_in_prompt=1
    __byndery_cd_saved_line=$READLINE_LINE
    __byndery_cd_saved_point=$READLINE_POINT
    __byndery_cd_pending=1
    READLINE_LINE=''
    READLINE_POINT=0
    if [ -n "$BYNDERY_CD_FILE" ] && [ -r "$BYNDERY_CD_FILE" ]; then
      local dir=''
      IFS= read -r dir < "$BYNDERY_CD_FILE" || true
      dir=${dir%$'\r'}
      if [ -n "$dir" ] && [ -d "$dir" ]; then
        builtin cd -- "$dir" 2>/dev/null || true
      fi
    fi
    __byndery_in_prompt=0
  }

  __byndery_silent_cd_end() {
    __byndery_in_prompt=1
    if [ "$__byndery_cd_pending" = 1 ]; then
      __byndery_cd_pending=0
      READLINE_LINE=$__byndery_cd_saved_line
      READLINE_POINT=$__byndery_cd_saved_point
      __byndery_cd_saved_line=''
      __byndery_cd_saved_point=0
    fi
    __byndery_in_prompt=0
  }

  if [[ $- == *i* ]]; then
    if bind -m emacs '"\e[24;6~": "\C-e\C-u"' 2>/dev/null; then
      bind -m vi-insert '"\e[24;6~": "\e0Di"' 2>/dev/null || true
      bind -m vi-command '"\e[24;6~": "0Di"' 2>/dev/null || true
      __byndery_clear_line_bound=1
      printf '\e]633;P;ClearLine=1\a'
    fi
    if [ -n "$BYNDERY_CD_FILE" ] && bind -m emacs -x '"\e[23;7~": __byndery_silent_cd_begin' 2>/dev/null; then
      bind -m emacs -x '"\e[23;8~": __byndery_silent_cd_end' 2>/dev/null || true
      bind -m emacs '"\e[23;6~": "\e[23;7~\C-m\e[23;8~"' 2>/dev/null || true
      bind -m vi-insert -x '"\e[23;7~": __byndery_silent_cd_begin' 2>/dev/null || true
      bind -m vi-insert -x '"\e[23;8~": __byndery_silent_cd_end' 2>/dev/null || true
      bind -m vi-insert '"\e[23;6~": "\e[23;7~\C-m\e[23;8~"' 2>/dev/null || true
      bind -m vi-command -x '"\e[23;7~": __byndery_silent_cd_begin' 2>/dev/null || true
      bind -m vi-command -x '"\e[23;8~": __byndery_silent_cd_end' 2>/dev/null || true
      bind -m vi-command '"\e[23;6~": "i\e[23;7~\C-m\e[23;8~"' 2>/dev/null || true
      __byndery_silent_cd_bound=1
      printf '\e]633;P;SilentCd=1\a'
    fi
  fi

  if [[ "$(declare -p PROMPT_COMMAND 2>/dev/null)" == "declare -a"* ]]; then
    PROMPT_COMMAND=(__byndery_precmd "${PROMPT_COMMAND[@]}" "$__byndery_tail")
  else
    PROMPT_COMMAND="__byndery_precmd${PROMPT_COMMAND:+; $PROMPT_COMMAND}; $__byndery_tail"
  fi
  [ -n "$__byndery_theme_on" ] && __byndery_theme
  __byndery_wrap_ps1
  trap '__byndery_preexec' DEBUG
fi

# The file tree sends " cd <folder>" with a leading space when it syncs with
# the terminal; this keeps those lines out of the history.
case ":$HISTCONTROL:" in *:ignorespace:*|*:ignoreboth:*) ;; *) HISTCONTROL="ignorespace${HISTCONTROL:+:$HISTCONTROL}" ;; esac

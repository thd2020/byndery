# OSC 133 command marks and OSC 7 working directory for zsh.
#
# The marks are printed from hooks rather than spliced into PROMPT, because
# Powerlevel10k and other themes rebuild PROMPT on every redraw. The status
# hook goes first so it sees the command's exit code; the prompt-start hook
# goes last so it fires right before the prompt is drawn.

autoload -Uz add-zsh-hook

typeset -gi __byndery_running=0

__byndery_status() {
  local code=$?
  if (( __byndery_running )); then
    print -n "\e]133;D;${code}\a"
    __byndery_running=0
  fi
  if [[ $PWD == /* ]]; then
    print -n "\e]7;file://${HOST}${PWD}\a"
  else
    print -n "\e]7;file://${HOST}/${PWD}\a"
  fi
  return code
}

__byndery_clear_line() {
  BUFFER=""
  CURSOR=0
  [[ $KEYMAP == vicmd ]] && zle vi-insert
}
zle -N __byndery_clear_line
bindkey -M emacs '^[[24;6~' __byndery_clear_line 2>/dev/null || true
bindkey -M viins '^[[24;6~' __byndery_clear_line 2>/dev/null || true
bindkey -M vicmd '^[[24;6~' __byndery_clear_line 2>/dev/null || true

typeset -gi __byndery_silent_cd_bound=0
if [[ -n $BYNDERY_CD_FILE ]]; then
  __byndery_silent_cd() {
    [[ -r $BYNDERY_CD_FILE ]] || return
    local dir
    dir=$(<"$BYNDERY_CD_FILE")
    dir=${dir%$'\r'}
    dir=${dir%$'\n'}
    [[ -n $dir && -d $dir ]] || return
    builtin cd -- "$dir" 2>/dev/null || return
    local fn
    for fn in $precmd_functions; do
      [[ $fn == __byndery_prompt_start ]] && continue
      (( $+functions[$fn] )) && "$fn"
    done
    zle reset-prompt
  }
  zle -N __byndery_silent_cd
  if bindkey -M emacs '^[[23;6~' __byndery_silent_cd 2>/dev/null; then
    bindkey -M viins '^[[23;6~' __byndery_silent_cd 2>/dev/null || true
    bindkey -M vicmd '^[[23;6~' __byndery_silent_cd 2>/dev/null || true
    __byndery_silent_cd_bound=1
  fi
fi

__byndery_prompt_start() {
  if (( __byndery_silent_cd_bound )); then
    print -n "\e]633;P;ClearLine=1\a\e]633;P;SilentCd=1\a\e]133;A\a"
  else
    print -n "\e]633;P;ClearLine=1\a\e]133;A\a"
  fi
}

# OSC 633;E carries the command line itself, escaped the way VS Code does:
# backslash doubled, semicolon and control characters as \xNN. byndery keeps
# it in its command memory.
__byndery_preexec() {
  setopt local_options extended_glob
  __byndery_running=1
  local line=$1
  line=${line//\\/\\\\}
  line=${line//;/\\x3b}
  # Every control character as \xNN, computed in place without a subprocess.
  line=${line//(#m)[[:cntrl:]]/\\x${(l:2::0:)$(( [##16] #MATCH ))}}
  print -rn -- $'\e]633;E;'"$line"$'\a'
  print -n "\e]133;C\a"
}

precmd_functions=(__byndery_status ${precmd_functions:#__byndery_*} __byndery_prompt_start)
add-zsh-hook preexec __byndery_preexec

# The file tree sends " cd <folder>" with a leading space when it syncs with
# the terminal; this keeps those lines out of the history.
setopt hist_ignore_space

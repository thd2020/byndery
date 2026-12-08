# Runs the user's .zshrc, or sensible defaults when there is none, then adds
# optional prompt packs (Starship or Powerlevel10k) and shell integration.

__byndery_prompt_before=$PROMPT

[[ -n $BYNDERY_MANAGED && -r $BYNDERY_MANAGED ]] && source $BYNDERY_MANAGED

if [[ -r $BYNDERY_USER_ZDOTDIR/.zshrc ]]; then
  ZDOTDIR=$BYNDERY_USER_ZDOTDIR
  source $BYNDERY_USER_ZDOTDIR/.zshrc
  __byndery_user_zshrc=1
else
  source $BYNDERY_ZDOTDIR/defaults.zsh
fi

# From here on zsh uses the user's folder, so it reads their .zlogin itself.
ZDOTDIR=$BYNDERY_USER_ZDOTDIR

# Optional prompt pack: Starship or Powerlevel10k (installed via byndery Packs).
# Skipped when the user configured their own prompt.
() {
  local style=${BYNDERY_PROMPT_STYLE:-auto}
  case $style in
    none|keep|off|0) return ;;
    starship)
      if [[ -n $BYNDERY_STARSHIP && -x $BYNDERY_STARSHIP ]]; then
        eval "$("$BYNDERY_STARSHIP" init zsh)"
        return
      elif (( $+commands[starship] )); then
        eval "$(starship init zsh)"
        return
      fi
      return
      ;;
  esac
  local has_user_prompt=0
  case $style in
    rainbow|lean|p10k|on|1) ;;
    *)
      (( $+functions[p10k] )) && has_user_prompt=1
      (( $+functions[starship_precmd] || $+functions[_omp_precmd] )) && has_user_prompt=1
      [[ -n $ZSH_THEME && $ZSH_THEME != robbyrussell ]] && has_user_prompt=1
      [[ -n $__byndery_user_zshrc && $PROMPT != $__byndery_prompt_before ]] && has_user_prompt=1
      ;;
  esac
  (( has_user_prompt )) && return
  if [[ -n $BYNDERY_P10K && -r $BYNDERY_P10K/powerlevel10k.zsh-theme ]]; then
    source $BYNDERY_P10K/powerlevel10k.zsh-theme
    if [[ -r $BYNDERY_USER_ZDOTDIR/.p10k.zsh ]]; then
      source $BYNDERY_USER_ZDOTDIR/.p10k.zsh
    elif [[ $style == lean ]]; then
      source $BYNDERY_ZDOTDIR/p10k.zsh
    else
      source $BYNDERY_ZDOTDIR/p10k-rainbow.zsh
    fi
  elif [[ $style == auto && -n $BYNDERY_STARSHIP && -x $BYNDERY_STARSHIP ]]; then
    eval "$("$BYNDERY_STARSHIP" init zsh)"
  fi
}
unset __byndery_prompt_before __byndery_user_zshrc

source $BYNDERY_ZDOTDIR/integration.zsh
[[ $OSTYPE == (msys|cygwin)* ]] && source $BYNDERY_ZDOTDIR/tools.zsh
source $BYNDERY_ZDOTDIR/plugins.zsh

[[ -n $BYNDERY_MANAGED && -r $BYNDERY_MANAGED ]] && source $BYNDERY_MANAGED


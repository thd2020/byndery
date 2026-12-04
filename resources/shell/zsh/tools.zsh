# Optional MSYS2 pack helper: offer to install a missing command via pacman.
# Controlled by BYNDERY_OFFER_INSTALL=0 when disabled.

__byndery_pkg_for() {
  local c=$1 p
  for p in $c mingw-w64-ucrt-x86_64-$c; do
    pacman -Si -- $p &>/dev/null && { print -r -- $p; return 0 }
  done
  if [[ -r /var/lib/pacman/sync/msys.files ]]; then
    p=$(pacman -Fq -- /usr/bin/$c.exe 2>/dev/null)
    [[ -n $p ]] && { print -r -- ${${(f)p}[1]##*/}; return 0 }
  fi
  return 1
}

command_not_found_handler() {
  local cmd=$1
  print -ru2 -- "zsh: command not found: $cmd"
  [[ ${BYNDERY_OFFER_INSTALL:-0} == 1 && -t 0 && -t 2 ]] || return 127
  (( $+commands[pacman] )) || return 127
  local pkg
  pkg=$(__byndery_pkg_for $cmd) || return 127
  print -nu2 -- $'\e[2m'"byndery: $cmd is in the package $pkg."$'\e[0m'" Install it now? [y/N] "
  local answer
  read -k1 answer
  print -u2
  [[ $answer == [yY] ]] || return 127
  # Avoid partial upgrades (`pacman -Sy <pkg>`); install against the synced DB.
  pacman -S --needed --noconfirm -- $pkg || return 127
  rehash
  "$@"
}

# zsh reads this file first, because light grep sets ZDOTDIR for the agent's shells. It gives the user's
# own ZDOTDIR back, runs the user's own .zshenv, and then adds light grep. Shells started later see
# only the user's setting.
__light_grep_zdotdir=$ZDOTDIR
if [[ -n ${STAFF_LIGHT_GREP_ZDOTDIR-} ]]; then
  export ZDOTDIR=$STAFF_LIGHT_GREP_ZDOTDIR
else
  unset ZDOTDIR
fi
if [[ -r ${ZDOTDIR:-$HOME}/.zshenv ]]; then
  source "${ZDOTDIR:-$HOME}/.zshenv"
fi
if [[ ! -o login && ${ZSH_EXECUTION_STRING-} == *"exec '"*"' -c '"* ]]; then
  # Codex starts the command's shell from this one, with exec: that shell needs light grep, not this one.
  export ZDOTDIR=$__light_grep_zdotdir
elif [[ -r ${STAFF_LIGHT_GREP_DIR-}/shell.sh ]]; then
  source "$STAFF_LIGHT_GREP_DIR/shell.sh"
fi
unset __light_grep_zdotdir

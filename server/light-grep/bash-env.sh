# bash reads this file first, because light grep sets BASH_ENV for the agent's shells. It gives the
# user's own BASH_ENV back, reads that file as bash would, and then adds light grep. Shells started
# later see only the user's setting.
__light_grep_bash_env=$BASH_ENV
if [ -n "${STAFF_LIGHT_GREP_BASH_ENV-}" ]; then
  export BASH_ENV="$STAFF_LIGHT_GREP_BASH_ENV"
  # bash expands variables in this setting.
  eval "__light_grep_user_env=\"$BASH_ENV\""
  if [ -r "$__light_grep_user_env" ]; then . "$__light_grep_user_env"; fi
  unset __light_grep_user_env
else
  unset BASH_ENV
fi
case "${BASH_EXECUTION_STRING-}" in
  *"exec '"*"' -c '"*)
    # Codex starts the command's shell from this one, with exec: that shell needs light grep, not this one.
    export BASH_ENV="$__light_grep_bash_env"
    ;;
  *)
    if [ -r "${STAFF_LIGHT_GREP_DIR-}/shell.sh" ]; then . "$STAFF_LIGHT_GREP_DIR/shell.sh"; fi
    ;;
esac
unset __light_grep_bash_env

# The daemon sends complete NUL-delimited arguments, not Bash source to parse
# on this input. The evaluated program gets EOF on stdin and its own two pipes.
builtin shopt -s expand_aliases
exec 3>&1 >/dev/null
builtin printf R >&3
while IFS= builtin read -r -d '' __grimoire_out &&
      IFS= builtin read -r -d '' __grimoire_err &&
      IFS= builtin read -r -d '' __grimoire_cwd &&
      IFS= builtin read -r -d '' __grimoire_bin &&
      IFS= builtin read -r -d '' __grimoire_exe &&
      IFS= builtin read -r -d '' __grimoire_socket &&
      IFS= builtin read -r -d '' __grimoire_code; do
  __grimoire_kind=D
  __grimoire_status=1
  {
    if [[ ! $__grimoire_cwd ]] || builtin cd -- "$__grimoire_cwd"; then
      __grimoire_kind=E
      if [[ $__grimoire_bin ]]; then
        __grimoire_had_path=${PATH+x}
        __grimoire_injected=${PATH+"$PATH:"}$__grimoire_bin
        builtin export PATH="$__grimoire_injected"
        builtin export TARGETCALL_BIN="$__grimoire_exe" TARGETCALL_SOCKET="$__grimoire_socket"
      fi
      builtin eval -- "$__grimoire_code"
      __grimoire_status=$?
      if [[ $__grimoire_bin ]]; then
        builtin unset TARGETCALL_BIN TARGETCALL_SOCKET
        # Keep changes to PATH, removing only this turn's managed component.
        if [[ ${PATH+x} ]]; then
          if [[ ! $__grimoire_had_path && $PATH == "$__grimoire_injected" ]]; then
            builtin unset PATH
          else
            __grimoire_rest=$PATH
            __grimoire_path=
            __grimoire_sep=
            while :; do
              __grimoire_dir=${__grimoire_rest%%:*}
              if [[ $__grimoire_dir != "$__grimoire_bin" ]]; then
                __grimoire_path+=$__grimoire_sep$__grimoire_dir
                __grimoire_sep=:
              fi
              [[ $__grimoire_rest == *:* ]] || break
              __grimoire_rest=${__grimoire_rest#*:}
            done
            PATH=$__grimoire_path
          fi
        fi
      fi
    fi
  } </dev/null >"$__grimoire_out" 2>"$__grimoire_err" 3>&-
  builtin printf '%s%03d' "$__grimoire_kind" "$__grimoire_status" >&3
done

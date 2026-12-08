# BASH_ENV hook: sourced by the daemon's shell and by build steps; re-executes the same shell command line
# (recovered from /proc, so `bash -e -c '...'` and the daemon's stdin shell both keep their arguments) inside the
# layout namespace.
if [ -z "$CR_ENTERED" ] && [ -x /opt/camelrun/env/cr/cr-enter.sh ]; then
  mapfile -d '' __cr_args < /proc/$$/cmdline
  export CR_ENTERED=1
  exec unshare -Urm --kill-child /opt/camelrun/env/cr/cr-enter.sh "${__cr_args[@]}"
fi

#!/bin/sh
set -eu
host=${1:?Supply the SSH alias}
stack=${2:?Supply the Coolify service UUID}
case "$stack" in *[!a-z0-9]*) exit 2;; esac
address() {
  ip=$(ssh -o BatchMode=yes "$host" docker inspect --format "'{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}'" "supabase-$1-$stack")
  case "$ip" in ''|*[!0-9.]*) exit 2;; esac
  printf '%s' "$ip"
}
auth=$(address auth)
rest=$(address rest)
storage=$(address storage)
exec ssh -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -N \
 -L "127.0.0.1:54101:$auth:9999" -L "127.0.0.1:54102:$rest:3000" -L "127.0.0.1:54103:$storage:5000" "$host"

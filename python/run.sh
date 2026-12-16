#!/bin/sh
# The tests on every Python the package claims, with the oldest and the newest of each framework that runs there.
# Needs uv. sh run.sh            all of them
#           sh run.sh 3.12       one
# The oldest need a C compiler. In a container, from the top of the repository:
#   docker run --rm -v "$PWD":/repo:ro python:3.12 sh -c "pip install -q uv && sh /repo/python/run.sh"
failed=0
cd "$(dirname "$0")"
export PYTHONDONTWRITEBYTECODE=1

try() {
  python=$1; shift
  with=""
  for p in "$@"; do with="$with --with $p"; done
  echo "== Python $python: $*"
  # shellcheck disable=SC2086
  uv run -q --no-project --python "$python" --with pytest $with python -m pytest tests || failed=1
}

for v in ${*:-3.8 3.9 3.10 3.11 3.12 3.13 3.14}; do
  case $v in
    3.8) try 3.8 "django==3.2.*" "flask==2.0.*" "werkzeug<2.1" "fastapi==0.89.*" "httpx<0.28" "celery==5.2.*"
         try 3.8 "django==4.2.*" "flask==3.0.*" fastapi httpx celery ;;
    3.9) try 3.9 "django==4.2.*" "flask==2.3.*" "fastapi==0.100.*" "httpx<0.28" "celery==5.3.*" gevent ;;
    3.10) try 3.10 django flask fastapi httpx celery "gevent==24.2.*" ;;
    *) try "$v" django flask fastapi httpx celery gevent ;;
  esac
done
exit $failed

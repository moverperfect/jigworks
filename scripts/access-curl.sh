#!/usr/bin/env bash
#
# curl through Cloudflare Access with the live checks' service token
# (docs/development.md, Live checks). Takes curl's own arguments:
#
#   scripts/access-curl.sh -s https://app.jigworks.dev/api/me
#
# The headers reach curl on its standard input, so the secret never appears
# in a command line, where other users of the machine could read it. That
# leaves standard input taken: send a body with --data-binary @<file>.
#
# The caller picks the URLs, so they must be the platform's or the apps'. The
# script refuses options that would print the headers or send them on
# elsewhere (-v, --trace, --libcurl, --next, a config file), and curl's
# shortened forms of them, and ends with options that win over the caller's:
# no redirects, since curl sends -H headers on to wherever one points, and
# HTTPS only. -q skips ~/.curlrc.
set -euo pipefail
refuse() {
  echo "access-curl.sh: $1 could print the token or send it elsewhere, so the script refuses it. See docs/development.md, Live checks." >&2
  exit 2
}
for arg in "$@"; do
  case "$arg" in
    --trace*) refuse "$arg" ;;
    --*) for name in --verbose --trace --libcurl --next --config; do [[ "$name" == "${arg%%=*}"* ]] && refuse "$arg"; done ;;
    -*[vK:]*) refuse "$arg" ;;
  esac
done
: "${CF_ACCESS_CLIENT_ID:?is not set: see docs/development.md, Live checks.}"
: "${CF_ACCESS_CLIENT_SECRET:?is not set: see docs/development.md, Live checks.}"
printf 'CF-Access-Client-Id: %s\nCF-Access-Client-Secret: %s\n' "$CF_ACCESS_CLIENT_ID" "$CF_ACCESS_CLIENT_SECRET" |
  exec curl -q -H @- "$@" --max-redirs 0 --proto =https

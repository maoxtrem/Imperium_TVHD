#!/bin/sh
set -eu

: "${PLAYLIST_KEY:?Falta PLAYLIST_KEY en .env}"
: "${PAIR_SECRET:?Falta PAIR_SECRET en .env}"

exec npm start

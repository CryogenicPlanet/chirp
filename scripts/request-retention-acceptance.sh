#!/usr/bin/env bash
# Runs the request-record cleanup against a disposable database of the same version as the board acceptance.
set -euo pipefail
umask 077
engine=${1:?pg or mysql}
image=$(sed -n "s/^  $engine) database_image='\(.*\)' ;;$/\1/p" "$(dirname "$0")/remote-board-acceptance.sh")
test -n "$image"
config=$(mktemp -d)
container="comms-retention-$engine-$RANDOM"
trap 'docker rm -f "$container" >/dev/null 2>&1; rm -rf "$config"' EXIT
password=$(openssl rand -hex 16)
if [ "$engine" = pg ]; then
  port=5432 user=postgres
  docker run --detach --name "$container" --publish 127.0.0.1::5432 \
    --env POSTGRES_PASSWORD="$password" --env POSTGRES_DB=comms_initialize_boot "$image" >/dev/null
  ready() { docker exec "$container" pg_isready -h 127.0.0.1 -U postgres; }
else
  port=3306 user=root
  docker run --detach --name "$container" --publish 127.0.0.1::3306 \
    --env MYSQL_ROOT_PASSWORD="$password" --env MYSQL_DATABASE=comms_initialize_boot "$image" >/dev/null
  ready() { docker exec --env MYSQL_PWD="$password" "$container" mysql --host=127.0.0.1 -e 'SELECT 1'; }
fi
for attempt in $(seq 1 60); do
  if ready >/dev/null 2>&1; then break; fi
  test "$attempt" != 60
  sleep 1
done
published=$(docker port "$container" "$port/tcp" | head -n 1 | sed 's/.*://')
printf '{"host":"127.0.0.1","port":%s,"database":"comms_initialize_boot","username":"%s","password":"%s"}' \
  "$published" "$user" "$password" > "$config/$engine-initialize-boot.json"
result=$(bun packages/boot/test/fixtures/request-retention-native.ts "$engine" "$config")
test "$result" = passed

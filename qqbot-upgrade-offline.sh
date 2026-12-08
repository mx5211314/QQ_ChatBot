#!/usr/bin/env bash
# Run: sudo bash qqbot-upgrade-offline.sh (no host Node.js required).
set -Eeuo pipefail
umask 077
export LC_ALL=C
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
[[ $EUID -eq 0 ]] || die 'Run with sudo bash qqbot-upgrade-offline.sh'
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
cd -- "$root"
archive=qqbot-surf-prebuilt-update.tar.gz
image_archive=qqbot-surf-image-linux-amd64-20261208.tar
new_tag=qq-ai-chatbot:surf-verify-20261208
project=qq-ai-chatbot
release=''
paused=''
cleanup() {
  local status=$?
  trap - EXIT
  if [[ -n $paused ]]; then
    if ! docker unpause "$paused" >/dev/null; then
      printf 'Container remains paused. Run: sudo docker unpause %q\n' "$paused" >&2
    fi
  fi
  if (( status != 0 )); then
    printf 'Upgrade stopped. Review the error above.\n' >&2
    if [[ -n $release && -f $release/BACKUP_COMPLETE ]]; then
      printf 'Rollback command: sudo bash %q\n' "$release/rollback.sh" >&2
    fi
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP
for tool in docker tar sha256sum awk df flock find cp chmod date mkdir touch; do
  command -v "$tool" >/dev/null || die "Required command is missing: $tool"
done
exec 9>"$root/.qqbot-upgrade.lock"
flock -n 9 || die 'Another QQ bot upgrade or rollback is running.'
for file in "$archive" "$image_archive" compose.qqbot.yml .env; do
  [[ -f $file ]] || die "Missing file in $root: $file"
done
printf '%s  %s\n' \
  fa39b74b68a56b919712bf8acd1f1e02921a8e1fa3a167c9633c76affbf4d4c0 "$archive" \
  d4f52dc9d31b95ebe7663b995b0aad73a53c674f6184b40832d017dcf7db2661 "$image_archive" \
  | sha256sum -c -
docker compose version >/dev/null
[[ $(docker version --format '{{.Server.Os}}/{{.Server.Arch}}') == linux/amd64 ]] \
  || die 'This offline image requires a Linux amd64 Docker server.'
mapfile -t ids < <(docker ps --filter "label=com.docker.compose.project=$project" \
  --filter label=com.docker.compose.service=qqbot --format '{{.ID}}')
[[ ${#ids[@]} -eq 1 ]] || die 'Expected exactly one running QQ bot in project qq-ai-chatbot.'
cid=${ids[0]}
workdir=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$cid")
[[ $workdir == "$root" ]] || die "The running QQ bot belongs to a different directory: $workdir"
mount=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/app/data"}}{{.Type}} {{.Name}}{{end}}{{end}}' "$cid")
[[ $mount == 'volume qq-ai-chatbot_qqbot-data' ]] \
  || die 'The existing QQ data mount differs from this Compose release. Stopped before changes.'
config_files=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.config_files"}}' "$cid")
compose=(-p "$project" -f "$root/compose.qqbot.yml")
case $config_files in
  "$root/compose.qqbot.yml") mobile=0 ;;
  "$root/compose.qqbot.yml,$root/compose.qqbot.mobile.yml")
    mobile=1
    [[ -f compose.qqbot.mobile.yml ]] || die 'Existing mobile Compose file is missing.'
    compose+=(-f "$root/compose.qqbot.mobile.yml") ;;
  *) die "Unexpected existing Compose files: $config_files" ;;
esac
docker compose "${compose[@]}" config --quiet
docker_dir=$(docker info --format '{{.DockerRootDir}}')
# Measure from the host: UID 0 inside cap_drop: ALL cannot read private Codex dirs.
data_kib=$(du -sk -- "$(docker volume inspect --format "{{.Mountpoint}}" qq-ai-chatbot_qqbot-data)" | awk 'NR == 1 {print $1}')
[[ $data_kib =~ ^[0-9]+$ ]] || die 'Could not measure the QQ data backup size.'
need_kib=$((6 * 1024 * 1024 + data_kib))
for disk_path in "$root" "$docker_dir"; do
  free_kib=$(df -Pk -- "$disk_path" | awk 'NR == 2 {print $4}')
  [[ $free_kib =~ ^[0-9]+$ ]] || die "Cannot check disk space for $disk_path"
  (( free_kib >= need_kib )) || die "Need at least $need_kib KiB free at $disk_path for image and backup."
done
mkdir -p -- "$root/.releases"
chmod 700 -- "$root/.releases"
release="$root/.releases/offline-$(date -u +%Y%m%dT%H%M%SZ)-$$"
mkdir -- "$release"
mkdir -- "$release/source" "$release/incoming"
tar -xzf "$archive" -C "$release/incoming" --no-same-owner --no-same-permissions
[[ -z $(find "$release/incoming" -type l -print -quit) ]] || die 'Release contains a symbolic link.'
incoming_compose=(-p "$project" --project-directory "$root" -f "$release/incoming/compose.qqbot.yml")
if (( mobile )); then incoming_compose+=(-f "$release/incoming/compose.qqbot.mobile.yml"); fi
docker compose "${incoming_compose[@]}" config --quiet
old_image=$(docker inspect --format '{{.Image}}' "$cid")
rollback_tag="qq-ai-chatbot:rollback-offline-$(date -u +%Y%m%d%H%M%S)-$$"
docker image tag "$old_image" "$rollback_tag"
while IFS= read -r -d '' src; do
  name=${src##*/}
  case $name in
    *.mjs|*.js|*.html|*.json|*.yml|*.md|*.svg|*.webmanifest|*.cmd|*.ps1|Dockerfile|.dockerignore|.env.example)
      cp -p -- "$src" "$release/source/$name" ;;
  esac
done < <(find "$root" -maxdepth 1 -type f -print0)
printf 'services:\n  qqbot:\n    image: %s\n    pull_policy: never\n' "$rollback_tag" > "$release/rollback.yml"
{
  printf '#!/usr/bin/env bash\nset -Eeuo pipefail\numask 077\n'
  printf 'root=%q\nrelease=%q\nmobile=%q\n' "$root" "$release" "$mobile"
  cat <<'ROLLBACK'
[[ $EUID -eq 0 ]] || { echo 'Run this rollback script with sudo bash.' >&2; exit 1; }
cd -- "$root"
exec 9>"$root/.qqbot-upgrade.lock"
flock -n 9 || { echo 'Another QQ bot upgrade or rollback is running.' >&2; exit 1; }
[[ -f $release/BACKUP_COMPLETE ]] || { echo 'Backup incomplete; container not changed by upgrade.' >&2; exit 1; }
while IFS= read -r -d '' src; do cp -p -- "$src" "$root/${src##*/}"; done < <(find "$release/source" -maxdepth 1 -type f -print0)
compose=(-p qq-ai-chatbot -f "$root/compose.qqbot.yml")
if (( mobile )); then compose+=(-f "$root/compose.qqbot.mobile.yml"); fi
docker compose "${compose[@]}" -f "$release/rollback.yml" up -d --no-build --no-deps qqbot
docker compose "${compose[@]}" -f "$release/rollback.yml" ps
printf 'Previous program and image restored. Live data kept. Data snapshot: %s/data\n' "$release"
ROLLBACK
} > "$release/rollback.sh"
chmod 700 -- "$release/rollback.sh"
printf 'Loading the offline image. The existing QQ bot is still running.\n'
docker image load -i "$image_archive"
[[ $(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$new_tag") == linux/amd64 ]] \
  || die 'Loaded image has an unexpected architecture.'
new_image=$(docker image inspect --format '{{.Id}}' "$new_tag")
printf 'Backing up QQ data; the QQ bot will pause briefly.\n'
paused=$cid
docker pause "$cid" >/dev/null
docker cp -a "$cid:/app/data" "$release/data"
docker unpause "$cid" >/dev/null
paused=''
touch "$release/BACKUP_COMPLETE"
printf 'Backup ready: %s\nRollback: sudo bash %q\n' "$release" "$release/rollback.sh"
while IFS= read -r -d '' src; do cp -- "$src" "$root/${src##*/}"; done \
  < <(find "$release/incoming" -maxdepth 1 -type f -print0)
docker compose "${compose[@]}" config --quiet
docker image tag "$new_image" qq-ai-chatbot:20261205
docker compose "${compose[@]}" up -d --no-build --no-deps qqbot
new_cid=$(docker compose "${compose[@]}" ps -q qqbot)
[[ -n $new_cid ]] || die 'Updated QQ bot container is not running.'
# The monitor check uses Node.js inside the QQ bot, with no host Node.js install.
docker exec "$new_cid" node --input-type=module -e \
  'let ready=false;for(let i=0;i<20;i++){try{const r=await fetch("http://127.0.0.1:8766/",{signal:AbortSignal.timeout(1500)});if(r.ok){ready=true;break;}}catch{}await new Promise(r=>setTimeout(r,1000));}if(!ready)process.exit(1);'
docker compose "${compose[@]}" ps
printf '\nQQ bot container and monitor are running. Send a QQ message to verify the real reply.\nRollback: sudo bash %q\n' "$release/rollback.sh"

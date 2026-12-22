#!/bin/bash
# Shared path helpers for native FPK lifecycle scripts.

PATHS_CONF="${TRIM_PKGETC}/paths.conf"
ACCESSIBLE_FILE="${TRIM_PKGVAR}/accessible_paths"

default_config_path() {
  echo "${TRIM_PKGVAR}/config"
}

default_music_path() {
  echo "${TRIM_PKGVAR}/music"
}

default_downloads_path() {
  echo "${TRIM_PKGVAR}/downloads"
}

load_paths() {
  # 先保存 fnOS 传入的向导环境变量（不能被 paths.conf 覆盖丢失）
  local env_music="${wizard_music_path:-}"
  local env_downloads="${wizard_downloads_path:-}"
  local env_config="${wizard_config_path:-}"

  wizard_music_path=""
  wizard_downloads_path=""
  wizard_config_path=""

  if [ -f "${PATHS_CONF}" ]; then
    # shellcheck disable=SC1090
    . "${PATHS_CONF}"
  fi

  if [ -n "${env_music}" ]; then
    wizard_music_path="${env_music}"
  fi
  if [ -n "${env_downloads}" ]; then
    wizard_downloads_path="${env_downloads}"
  fi
  if [ -n "${env_config}" ]; then
    wizard_config_path="${env_config}"
  fi
}

save_paths() {
  local music="${1:-}"
  local downloads="${2:-}"
  local config="${3:-}"
  mkdir -p "${TRIM_PKGETC}" 2>/dev/null || true
  cat > "${PATHS_CONF}" <<EOF
wizard_music_path="${music}"
wizard_downloads_path="${downloads}"
wizard_config_path="${config}"
EOF
}

save_accessible_paths() {
  mkdir -p "${TRIM_PKGVAR}/log" 2>/dev/null || true
  if [ -n "${TRIM_DATA_ACCESSIBLE_PATHS}" ]; then
    echo "${TRIM_DATA_ACCESSIBLE_PATHS}" > "${ACCESSIBLE_FILE}" 2>/dev/null || true
  fi
}

log_config() {
  mkdir -p "${TRIM_PKGVAR}/log" 2>/dev/null || true
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" >> "${TRIM_PKGVAR}/log/config.log" 2>/dev/null || true
}

json_escape() {
  printf '%s' "${1:-}" | sed 's/\\/\\\\/g; s/"/\\"/g'
}

parse_accessible_paths() {
  local raw="${1:-${TRIM_DATA_ACCESSIBLE_PATHS}}"
  local auth_music=""
  local auth_downloads=""

  if [ -z "${raw}" ] && [ -f "${ACCESSIBLE_FILE}" ]; then
    raw="$(tr -d '\r' < "${ACCESSIBLE_FILE}" 2>/dev/null)"
  fi

  if [ -z "${raw}" ]; then
    return 1
  fi

  if echo "${raw}" | grep -q '^\['; then
    # 兼容 [" /path "] 与 [{ "path": "/path" }]；优先用 node 解析
    if command -v node >/dev/null 2>&1; then
      auth_music="$(PATH_JSON="${raw}" node -e '
        try {
          const a = JSON.parse(process.env.PATH_JSON || "[]");
          const pick = (x) => {
            if (!x) return "";
            if (typeof x === "string") return x.trim();
            if (typeof x === "object") return String(x.path || x.host || x.filePath || x.dirPath || "").trim();
            return "";
          };
          const list = Array.isArray(a) ? a : [a];
          process.stdout.write(pick(list[0]) || "");
        } catch { process.stdout.write(""); }
      ' 2>/dev/null || true)"
      auth_downloads="$(PATH_JSON="${raw}" node -e '
        try {
          const a = JSON.parse(process.env.PATH_JSON || "[]");
          const pick = (x) => {
            if (!x) return "";
            if (typeof x === "string") return x.trim();
            if (typeof x === "object") return String(x.path || x.host || x.filePath || x.dirPath || "").trim();
            return "";
          };
          const list = Array.isArray(a) ? a : [a];
          process.stdout.write(pick(list[1]) || pick(list[0]) || "");
        } catch { process.stdout.write(""); }
      ' 2>/dev/null || true)"
    fi
    if [ -z "${auth_music}" ]; then
      # 回退：抓取形如 /vol… 的路径片段
      auth_music="$(echo "${raw}" | grep -oE '/vol[^"[:space:],}]+' | sed -n '1p')"
      auth_downloads="$(echo "${raw}" | grep -oE '/vol[^"[:space:],}]+' | sed -n '2p')"
    fi
  else
    auth_music="${raw%%:*}"
    if [ "${raw}" != "${auth_music}" ]; then
      auth_downloads="${raw#*:}"
      auth_downloads="${auth_downloads%%:*}"
    fi
  fi

  if [ -z "${auth_downloads}" ]; then
    auth_downloads="${auth_music}"
  fi

  RESOLVED_MUSIC="${auth_music}"
  RESOLVED_DOWNLOADS="${auth_downloads}"
  [ -n "${RESOLVED_MUSIC}" ]
}

resolve_paths() {
  load_paths

  local music="${wizard_music_path}"
  local downloads="${wizard_downloads_path}"
  local auth_music=""
  local auth_downloads=""
  local default_music default_downloads

  default_music="$(default_music_path)"
  default_downloads="$(default_downloads_path)"

  if parse_accessible_paths; then
    auth_music="${RESOLVED_MUSIC}"
    auth_downloads="${RESOLVED_DOWNLOADS}"
  fi

  if [ -n "${auth_music}" ]; then
    if [ -z "${music}" ] || [ "${music}" = "${default_music}" ]; then
      music="${auth_music}"
    fi
  fi
  if [ -n "${auth_downloads}" ]; then
    if [ -z "${downloads}" ] || [ "${downloads}" = "${default_downloads}" ]; then
      downloads="${auth_downloads}"
    fi
  fi

  if [ -n "${music}" ] && [ -z "${downloads}" ]; then
    downloads="${music}"
  fi

  RESOLVED_MUSIC="${music}"
  RESOLVED_DOWNLOADS="${downloads}"

  [ -n "${RESOLVED_MUSIC}" ] && [ -n "${RESOLVED_DOWNLOADS}" ]
}

resolve_config_path() {
  load_paths
  if [ -n "${wizard_config_path}" ]; then
    echo "${wizard_config_path}"
  else
    default_config_path
  fi
}

paths_ready() {
  load_paths
  [ -n "${wizard_music_path}" ] && [ -n "${wizard_downloads_path}" ]
}

# 给包用户补飞牛 TrimACL（仅 POSIX setfacl 无效：/vol1 受 TrimACL 管控）。
# 向导填绝对路径时系统未必自动授权；无 ACE 会导致扫库 index=0。
# 注意：勿用 bash 只读变量名 UID。
ensure_pkg_user_acl() {
  local user="${TRIM_APPNAME:-lemon-music}"
  local path
  local pkg_uid=""
  local parent=""
  local trimacl_bin=""

  if ! pkg_uid="$(id -u "${user}" 2>/dev/null)"; then
    log_config "acl skip: user ${user} missing"
    return 0
  fi
  [ -n "${pkg_uid}" ] || return 0

  export PATH="/usr/trim/bin:${PATH:-}"
  export LD_LIBRARY_PATH="/usr/trim/lib:${LD_LIBRARY_PATH:-}"
  if command -v trimacl >/dev/null 2>&1; then
    trimacl_bin="$(command -v trimacl)"
  elif [ -x /usr/trim/bin/trimacl ]; then
    trimacl_bin=/usr/trim/bin/trimacl
  fi

  for path in "$@"; do
    [ -n "${path}" ] || continue
    [ -e "${path}" ] || continue

    if [ -n "${trimacl_bin}" ]; then
      # 与商店其它音乐类应用一致：读写执行 + 文件/目录继承
      if "${trimacl_bin}" -m "a:u:${pkg_uid}:rwxpdDaAeEc:sfd" "${path}" >/dev/null 2>&1; then
        log_config "trimacl ok u:${pkg_uid} ${path}"
      else
        log_config "trimacl fail u:${pkg_uid} ${path}"
      fi
      # 父目录遍历（self）
      parent="$(dirname "${path}")"
      while [ -n "${parent}" ] && [ "${parent}" != "/" ]; do
        case "${parent}" in
          /vol*|/share*|/mnt*)
            "${trimacl_bin}" -m "a:u:${pkg_uid}:x:s" "${parent}" >/dev/null 2>&1 || true
            ;;
        esac
        # /vol1 只需 x；更深一层给 rx
        if [ "${parent}" != "/vol1" ] && [ "${parent}" != "/vol2" ]; then
          "${trimacl_bin}" -m "a:u:${pkg_uid}:rx:s" "${parent}" >/dev/null 2>&1 || true
        fi
        parent="$(dirname "${parent}")"
        # 最多爬到卷根
        case "${parent}" in
          /vol1|/vol2|/share|/mnt) break ;;
        esac
      done
    elif command -v setfacl >/dev/null 2>&1; then
      setfacl -R -m "u:${user}:rX" "${path}" 2>/dev/null || true
      setfacl -R -d -m "u:${user}:rX" "${path}" 2>/dev/null || true
      log_config "setfacl fallback u:${user} ${path}"
    else
      log_config "acl skip: no trimacl/setfacl for ${path}"
    fi
  done
  return 0
}

write_mounts_meta() {
  local music="${1:-}"
  local downloads="${2:-}"
  local config="${3:-}"
  local em ed
  em="$(json_escape "${music}")"
  ed="$(json_escape "${downloads}")"
  mkdir -p "${config}" 2>/dev/null || true
  cat > "${config}/mounts.json" <<EOF
{"music":{"host":"${em}","container":"${em}"},"downloads":{"host":"${ed}","container":"${ed}"},"native":true}
EOF
}

apply_saved_paths() {
  save_accessible_paths

  if ! resolve_paths; then
    log_config "paths incomplete, saved accessible only"
    return 1
  fi

  local config
  config="$(resolve_config_path)"
  save_paths "${RESOLVED_MUSIC}" "${RESOLVED_DOWNLOADS}" "${config}"
  mkdir -p "${config}" "${RESOLVED_MUSIC}" "${RESOLVED_DOWNLOADS}" 2>/dev/null || true
  write_mounts_meta "${RESOLVED_MUSIC}" "${RESOLVED_DOWNLOADS}" "${config}"
  ensure_pkg_user_acl "${RESOLVED_MUSIC}" "${RESOLVED_DOWNLOADS}"
  touch "${config}/.user-paths-configured" 2>/dev/null || true
  log_config "saved music=${RESOLVED_MUSIC} downloads=${RESOLVED_DOWNLOADS} config=${config}"
  return 0
}

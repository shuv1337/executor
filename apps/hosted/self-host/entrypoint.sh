#!/bin/sh
set -eu

refuse() {
  echo "$1" >&2
  exit 1
}

# Check each component before using it, including components before "..".
# Keep the resulting absolute path for the data-directory comparisons.
check_directory_path() {
  case "$1" in
    /*) remaining="$1" ;;
    *) remaining="$(pwd -P)/$1" ;;
  esac
  checked_directory=
  while [ -n "$remaining" ]; do
    component="${remaining%%/*}"
    case "$remaining" in
      */*) remaining="${remaining#*/}" ;;
      *) remaining= ;;
    esac
    case "$component" in
      '' | .) ;;
      ..) checked_directory="${checked_directory%/*}" ;;
      *)
        checked_directory="$checked_directory/$component"
        if [ -L "$checked_directory" ]; then
          refuse "Data and log paths must not contain symbolic links: $checked_directory"
        fi
        if [ -e "$checked_directory" ] && [ ! -d "$checked_directory" ]; then
          refuse "Data and log paths must be directories: $checked_directory"
        fi
        ;;
    esac
  done
  checked_directory="${checked_directory:-/}"
}

# Railway mounts fresh volumes as root. Prepare only the mount directory, never
# recursively change ownership of existing data, then drop privileges.
if [ "$(id -u)" = 0 ]; then
  check_directory_path "${EXECUTOR_DATA_DIR:-/app/data}"
  data_dir_root="$checked_directory"
  check_directory_path "${EXECUTOR_MOTEL_DATA_DIR:-/app/motel-data}"
  motel_dir_root="$checked_directory"
  log_dir="${EXECUTOR_LOG_DIR:-}"
  create_log_dir=false
  if [ -n "$log_dir" ]; then
    case "$log_dir" in
      /) refuse 'EXECUTOR_LOG_DIR must not be the root directory.' ;;
      /*) ;;
      *) refuse 'EXECUTOR_LOG_DIR must be an absolute path.' ;;
    esac
    case "$log_dir" in
      */ | *//* | */./* | */../* | */. | */..)
        refuse 'EXECUTOR_LOG_DIR must be a clean absolute path.'
        ;;
    esac
    check_directory_path "$log_dir"
    for data_dir in "$data_dir_root" "$motel_dir_root"; do
      case "$data_dir" in
        "$log_dir" | "$log_dir/"*)
          refuse 'EXECUTOR_LOG_DIR must be separate from the product and telemetry data directories.'
          ;;
      esac
    done
    case "$log_dir" in
      "${motel_dir_root%/}/"*)
        refuse 'EXECUTOR_LOG_DIR must be outside the telemetry data directory.'
        ;;
    esac
    # Keep in sync with productDataDirectories in native/logs.go.
    for reserved in product hosted.pglite hosted.pglite.lock builds workerd repositories apps-host app-data workflow-engine motel; do
      reserved_dir="${data_dir_root%/}/$reserved"
      case "$log_dir" in
        "$reserved_dir" | "$reserved_dir/"*)
          refuse "EXECUTOR_LOG_DIR must not be inside the product's $reserved directory."
          ;;
      esac
    done

    if [ ! -d "$log_dir" ]; then
      create_log_dir=true
    else
      case "$log_dir" in
        "${data_dir_root%/}/"*) ;;
        *)
          owner="$(stat -c %u -- "$log_dir")"
          if [ "$owner" != "$(id -u executor)" ]; then
            if [ "$owner" != 0 ] || [ "$(stat -c %m -- "$log_dir")" != "$log_dir" ]; then
              refuse 'An existing EXECUTOR_LOG_DIR outside the product data directory must be owned by executor or be an empty root-owned mount point.'
            fi
            for entry in "$log_dir"/* "$log_dir"/.[!.]* "$log_dir"/..?*; do
              if [ -e "$entry" ] || [ -L "$entry" ]; then
                refuse 'A root-owned EXECUTOR_LOG_DIR mount point outside the product data directory must be empty.'
              fi
            done
          fi
          ;;
      esac
    fi
  fi
  for data_dir in "$data_dir_root" "$motel_dir_root"; do
    mkdir -p -- "$data_dir"
    chown --no-dereference executor:executor "$data_dir"
    chmod 700 "$data_dir"
  done
  if [ -n "$log_dir" ]; then
    if [ "$create_log_dir" = true ]; then
      mkdir -p -- "${log_dir%/*}/"
      mkdir -m 700 -- "$log_dir"
    fi
    chown --no-dereference executor:executor "$log_dir"
    chmod 700 "$log_dir"
  fi
  exec gosu executor "$@"
fi
exec "$@"

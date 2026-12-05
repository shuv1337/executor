#!/bin/sh
set -eu

# Railway mounts fresh volumes as root. Prepare only the mount directory, never
# recursively change ownership of existing data, then drop privileges.
if [ "$(id -u)" = 0 ]; then
  data_dir_root="${EXECUTOR_DATA_DIR:-/app/data}"
  motel_dir_root="${EXECUTOR_MOTEL_DATA_DIR:-/app/motel-data}"
  log_dir="${EXECUTOR_LOG_DIR:-}"
  # The optional persistent log directory may be inside the product data
  # directory or on its own volume, never one of the data directories or a
  # directory above them. The host checks it again after following links.
  if [ -n "$log_dir" ]; then
    case "$log_dir" in
      /) echo 'EXECUTOR_LOG_DIR must not be the root directory.' >&2; exit 1 ;;
      /*) ;;
      *) echo 'EXECUTOR_LOG_DIR must be an absolute path.' >&2; exit 1 ;;
    esac
    case "$log_dir" in
      */ | *//* | */./* | */../* | */. | */..)
        echo 'EXECUTOR_LOG_DIR must be a clean absolute path.' >&2
        exit 1
        ;;
    esac
    for data_dir in "${data_dir_root%/}" "${motel_dir_root%/}"; do
      case "$data_dir/" in
        "$log_dir"/*)
          echo 'EXECUTOR_LOG_DIR must be separate from the product and telemetry data directories.' >&2
          exit 1
          ;;
      esac
    done
    case "$log_dir/" in
      "${motel_dir_root%/}"/*)
        echo 'EXECUTOR_LOG_DIR must be outside the telemetry data directory.' >&2
        exit 1
        ;;
    esac
  fi
  for data_dir in "$data_dir_root" "$motel_dir_root" ${log_dir:+"$log_dir"}; do
    if [ -L "$data_dir" ]; then
      echo 'Data and log directories must not be symbolic links.' >&2
      exit 1
    fi
    mkdir -p "$data_dir"
    chown --no-dereference executor:executor "$data_dir"
    chmod 700 "$data_dir"
  done
  exec gosu executor "$@"
fi
exec "$@"

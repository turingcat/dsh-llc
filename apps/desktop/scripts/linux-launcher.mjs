/** Install a POSIX Linux launcher wrapper that configures GTK3/X11/Fcitx IME before Electron starts. */

import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const WRAPPER_MARKER = '# HeyBuddy Linux IME launcher wrapper'

/**
 * Render the POSIX `/bin/sh` launcher script that wraps the packaged Linux Electron binary.
 *
 * Chromium reads `GTK_IM_MODULE`, `XMODIFIERS`, `--gtk-version`, and `--ozone-platform` very
 * early during Linux toolkit/Ozone initialization, before JavaScript executes. Wrapping the
 * installed executable guarantees that desktop-entry launches (`.desktop`), `/usr/bin` symlinks,
 * and unpacked `tar.gz` launches all receive working Fcitx/Sogou IME defaults on KylinOS while
 * passing `ELECTRON_RUN_AS_NODE=1` straight through to the ELF binary without Chromium flags.
 *
 * @param executableName - Installed binary basename (default `heybuddy`).
 * @returns Executable POSIX shell script contents.
 */
export function renderLinuxLauncherScript(executableName = 'heybuddy') {
  if (typeof executableName !== 'string' || executableName.trim() === '' || /[/\\\0\r\n'"]/u.test(executableName)) {
    throw new Error(`desktop linux launcher: invalid executable name ${JSON.stringify(executableName)}`)
  }
  return `#!/bin/sh
${WRAPPER_MARKER}
set -e

launcher=$0
while [ -L "$launcher" ]; do
  case "$launcher" in
    */*) parent=\${launcher%/*} ;;
    *) parent=. ;;
  esac
  directory=$(CDPATH= cd -- "\${parent:-/}" && pwd -P)
  target=$(/usr/bin/readlink "$launcher" 2>/dev/null || readlink "$launcher")
  case "$target" in
    /*) launcher=$target ;;
    *) launcher=$directory/$target ;;
  esac
done
case "$launcher" in
  */*) parent=\${launcher%/*} ;;
  *) parent=. ;;
esac
dir=$(CDPATH= cd -- "\${parent:-/}" && pwd -P)
bin="$dir/${executableName}.bin"

# Pass ELECTRON_RUN_AS_NODE straight through without injecting Chromium flags.
if [ "\${ELECTRON_RUN_AS_NODE:-}" = "1" ]; then
  exec "$bin" "$@"
fi

has_gtk3_im_module() {
  mod="im-$1.so"
  if [ -n "\${GTK_IM_MODULE_FILE:-}" ] || [ -n "\${GTK_PATH:-}" ]; then
    return 0
  fi
  for p in \\
    "/usr/lib/aarch64-linux-gnu/gtk-3.0/"*"/immodules/$mod" \\
    "/usr/lib/x86_64-linux-gnu/gtk-3.0/"*"/immodules/$mod" \\
    "/usr/lib/"*"/gtk-3.0/"*"/immodules/$mod" \\
    "/usr/lib/gtk-3.0/"*"/immodules/$mod" \\
    "/usr/lib64/gtk-3.0/"*"/immodules/$mod" \\
    "/usr/local/lib/"*"/gtk-3.0/"*"/immodules/$mod" \\
    "/usr/local/lib/gtk-3.0/"*"/immodules/$mod"
  do
    if [ -f "$p" ]; then
      return 0
    fi
  done
  return 1
}

# Detect active Fcitx / Sogou Pinyin framework when desktop launches omit or mismatch GTK_IM_MODULE.
detected_im=
if [ -n "\${DSH_DESKTOP_LINUX_IM_MODULE:-}" ]; then
  detected_im=$DSH_DESKTOP_LINUX_IM_MODULE
else
  case "\${QT_IM_MODULE:-}" in
    fcitx5) detected_im=fcitx5 ;;
    fcitx) detected_im=fcitx ;;
  esac
  if [ -z "$detected_im" ]; then
    case "\${XMODIFIERS:-}" in
      *@im=fcitx5*) detected_im=fcitx5 ;;
      *@im=fcitx*) detected_im=fcitx ;;
    esac
  fi
  if [ -z "$detected_im" ] && command -v pgrep >/dev/null 2>&1; then
    uid=$(id -u 2>/dev/null || true)
    if [ -n "$uid" ]; then
      if pgrep -u "$uid" -x fcitx5 >/dev/null 2>&1; then
        detected_im=fcitx5
      elif pgrep -u "$uid" -x fcitx >/dev/null 2>&1 || pgrep -u "$uid" -x fcitx-dbus-watcher >/dev/null 2>&1 || pgrep -u "$uid" -f 'sogou.*(qimpanel|ime|pinyin)' >/dev/null 2>&1; then
        detected_im=fcitx
      fi
    fi
  fi
fi

if [ -n "$detected_im" ]; then
  if [ -n "\${DSH_DESKTOP_LINUX_IM_MODULE:-}" ]; then
    export GTK_IM_MODULE="$detected_im"
  else
    should_set_gtk_im=0
    case "\${GTK_IM_MODULE:-}" in
      ""|xim|none) should_set_gtk_im=1 ;;
      ibus)
        uid=\${uid:-$(id -u 2>/dev/null || true)}
        if [ "\${QT_IM_MODULE:-}" = "$detected_im" ] || [ "\${XMODIFIERS:-}" = "@im=$detected_im" ]; then
          should_set_gtk_im=1
        elif [ -n "$uid" ] && command -v pgrep >/dev/null 2>&1 && ! pgrep -u "$uid" -x ibus-daemon >/dev/null 2>&1; then
          should_set_gtk_im=1
        fi
        ;;
    esac
    if [ "$should_set_gtk_im" -eq 1 ]; then
      if has_gtk3_im_module "$detected_im"; then
        export GTK_IM_MODULE="$detected_im"
      else
        export GTK_IM_MODULE=xim
      fi
    fi
  fi
  if [ -z "\${XMODIFIERS:-}" ]; then
    export XMODIFIERS="@im=$detected_im"
  fi
  if [ -z "\${QT_IM_MODULE:-}" ]; then
    export QT_IM_MODULE="$detected_im"
  fi
fi

has_gtk_version=0
has_ozone_platform=0
has_wayland_ime=0
has_wayland_ti=0
for arg in "$@"; do
  case "$arg" in
    --gtk-version|--gtk-version=*) has_gtk_version=1 ;;
    --ozone-platform|--ozone-platform=*|--ozone-platform-hint|--ozone-platform-hint=*) has_ozone_platform=1 ;;
    --enable-wayland-ime) has_wayland_ime=1 ;;
    --wayland-text-input-version|--wayland-text-input-version=*) has_wayland_ti=1 ;;
  esac
done

# Pin GTK 3 by default so Chromium loads im-fcitx.so (Fcitx 4 / Sogou has no GTK 4 module).
extra_gtk=
if [ "$has_gtk_version" -eq 0 ]; then
  gtk_pref=\${DSH_DESKTOP_LINUX_GTK_VERSION:-3}
  if [ "$gtk_pref" != "auto" ] && [ -n "$gtk_pref" ]; then
    extra_gtk="--gtk-version=$gtk_pref"
  fi
fi

# Prefer X11/XWayland under Wayland when DISPLAY is present and not using fcitx5;
# enable Wayland IME when running natively on Wayland.
extra_ozone=
extra_ime=
extra_ti=
is_wayland=0
if [ -n "\${WAYLAND_DISPLAY:-}" ] || [ "\${XDG_SESSION_TYPE:-}" = "wayland" ]; then
  is_wayland=1
fi

if [ "$has_ozone_platform" -eq 0 ]; then
  ozone_pref=\${DSH_DESKTOP_LINUX_OZONE_PLATFORM:-}
  if [ -n "$ozone_pref" ] && [ "$ozone_pref" != "auto" ]; then
    extra_ozone="--ozone-platform=$ozone_pref"
  elif [ "$is_wayland" -eq 1 ] && [ -n "\${DISPLAY:-}" ] && [ "\${GTK_IM_MODULE:-}" != "fcitx5" ]; then
    extra_ozone="--ozone-platform=x11"
  fi
fi

if [ "$has_wayland_ime" -eq 0 ]; then
  if [ "$extra_ozone" = "--ozone-platform=wayland" ] || { [ -z "$extra_ozone" ] && [ "$has_ozone_platform" -eq 0 ] && [ "$is_wayland" -eq 1 ]; }; then
    extra_ime="--enable-wayland-ime"
    if [ "$has_wayland_ti" -eq 0 ]; then
      extra_ti="--wayland-text-input-version=3"
    fi
  fi
fi

set -- \${extra_gtk:+"$extra_gtk"} \${extra_ozone:+"$extra_ozone"} \${extra_ime:+"$extra_ime"} \${extra_ti:+"$extra_ti"} "$@"
exec "$bin" "$@"
`
}

/**
 * Wrap the packaged Linux Electron executable in `appOutDir` with the POSIX IME launcher.
 * Idempotent if already wrapped.
 * @param {string} appOutDir - electron-builder unpacked Linux output directory.
 * @param {string} [executableName='heybuddy'] - Executable basename.
 * @returns {{ launcherPath: string, binaryPath: string }} Paths to the wrapper and renamed ELF binary.
 */
export function installLinuxLauncherWrapper(appOutDir, executableName = 'heybuddy') {
  const launcherPath = join(appOutDir, executableName)
  const binaryPath = join(appOutDir, `${executableName}.bin`)
  const script = renderLinuxLauncherScript(executableName)

  if (existsSync(binaryPath) && existsSync(launcherPath)) {
    const existing = readFileSync(launcherPath, 'utf8')
    if (existing.includes(WRAPPER_MARKER)) {
      writeFileSync(launcherPath, script, { mode: 0o755 })
      chmodSync(launcherPath, 0o755)
      return { launcherPath, binaryPath }
    }
  }

  if (!existsSync(launcherPath)) {
    throw new Error(`desktop linux launcher: expected executable at ${launcherPath}`)
  }

  renameSync(launcherPath, binaryPath)
  writeFileSync(launcherPath, script, { mode: 0o755 })
  chmodSync(launcherPath, 0o755)
  return { launcherPath, binaryPath }
}

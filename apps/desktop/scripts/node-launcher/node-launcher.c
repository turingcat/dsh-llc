#define WIN32_LEAN_AND_MEAN
#define UNICODE
#define _UNICODE
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0601
#endif
#include <windows.h>

#define MAX_LAUNCHER_PATH 32768

static void write_stderr(const char* message) {
  HANDLE stderr_handle = GetStdHandle(STD_ERROR_HANDLE);
  if (stderr_handle == INVALID_HANDLE_VALUE || stderr_handle == NULL) return;
  DWORD len = 0;
  while (message[len] != '\0') len++;
  DWORD written = 0;
  WriteFile(stderr_handle, message, len, &written, NULL);
}

static int file_exists(LPCWSTR path) {
  DWORD attrs = GetFileAttributesW(path);
  return attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0;
}

static size_t wlen(LPCWSTR s) {
  size_t n = 0;
  while (s[n] != L'\0') n++;
  return n;
}

static int copy_wstr(LPWSTR dst, size_t cap, LPCWSTR src) {
  size_t n = wlen(src);
  if (n + 1 > cap) return 0;
  CopyMemory(dst, src, (n + 1) * sizeof(WCHAR));
  return 1;
}

static int resolve_exe_dir(LPWSTR out, DWORD cap) {
  DWORD len = GetModuleFileNameW(NULL, out, cap);
  if (len == 0 || len >= cap) return 0;
  DWORD i = len;
  while (i > 0) {
    i--;
    if (out[i] == L'\\' || out[i] == L'/') {
      out[i] = L'\0';
      return 1;
    }
  }
  return 0;
}

static int resolve_relative(LPCWSTR base_dir, LPCWSTR rel, LPWSTR out, DWORD cap) {
  size_t blen = wlen(base_dir);
  size_t rlen = wlen(rel);
  if (blen + 1 + rlen + 1 > MAX_LAUNCHER_PATH) return 0;
  LPWSTR joined = (LPWSTR)HeapAlloc(GetProcessHeap(), 0, (blen + 1 + rlen + 1) * sizeof(WCHAR));
  if (joined == NULL) return 0;
  CopyMemory(joined, base_dir, blen * sizeof(WCHAR));
  joined[blen] = L'\\';
  CopyMemory(joined + blen + 1, rel, (rlen + 1) * sizeof(WCHAR));
  DWORD resolved = GetFullPathNameW(joined, cap, out, NULL);
  HeapFree(GetProcessHeap(), 0, joined);
  return resolved > 0 && resolved < cap;
}

static int is_absolute_win_path(LPCWSTR path) {
  size_t n = wlen(path);
  if (n >= 2 && path[1] == L':') return 1;
  if (n >= 2 && (path[0] == L'\\' || path[0] == L'/') && (path[1] == L'\\' || path[1] == L'/')) return 1;
  return 0;
}

static int read_pointer_file(LPCWSTR pointer_path, LPCWSTR base_dir, LPWSTR out, DWORD cap) {
  HANDLE file = CreateFileW(
    pointer_path,
    GENERIC_READ,
    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
    NULL,
    OPEN_EXISTING,
    FILE_ATTRIBUTE_NORMAL,
    NULL
  );
  if (file == INVALID_HANDLE_VALUE) return 0;

  char utf8[4096];
  DWORD read_bytes = 0;
  BOOL ok = ReadFile(file, utf8, sizeof(utf8) - 1, &read_bytes, NULL);
  CloseHandle(file);
  if (!ok || read_bytes == 0) return 0;

  DWORD start = 0;
  if (read_bytes >= 3 && (unsigned char)utf8[0] == 0xEF && (unsigned char)utf8[1] == 0xBB && (unsigned char)utf8[2] == 0xBF) {
    start = 3;
  }
  while (start < read_bytes && (utf8[start] == ' ' || utf8[start] == '\t' || utf8[start] == '\r' || utf8[start] == '\n')) {
    start++;
  }
  while (read_bytes > start && (utf8[read_bytes - 1] == ' ' || utf8[read_bytes - 1] == '\t' || utf8[read_bytes - 1] == '\r' || utf8[read_bytes - 1] == '\n')) {
    read_bytes--;
  }
  if (read_bytes <= start) return 0;

  WCHAR wide[4096];
  int wide_len = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8 + start, (int)(read_bytes - start), wide, 4095);
  if (wide_len <= 0) return 0;
  wide[wide_len] = L'\0';

  if (is_absolute_win_path(wide)) {
    return copy_wstr(out, cap, wide) && file_exists(out);
  }
  return resolve_relative(base_dir, wide, out, cap) && file_exists(out);
}

static int resolve_electron_executable(LPWSTR out, DWORD cap) {
  DWORD env_len = GetEnvironmentVariableW(L"DSH_DESKTOP_NODE_EXECUTABLE", out, cap);
  if (env_len > 0 && env_len < cap && file_exists(out)) {
    return 1;
  }

  LPWSTR exe_dir = (LPWSTR)HeapAlloc(GetProcessHeap(), 0, cap * sizeof(WCHAR));
  if (exe_dir == NULL) return 0;
  if (!resolve_exe_dir(exe_dir, cap)) {
    HeapFree(GetProcessHeap(), 0, exe_dir);
    return 0;
  }

  LPWSTR pointer_path = (LPWSTR)HeapAlloc(GetProcessHeap(), 0, cap * sizeof(WCHAR));
  if (pointer_path != NULL) {
    if (resolve_relative(exe_dir, L"electron-executable.path", pointer_path, cap)) {
      if (read_pointer_file(pointer_path, exe_dir, out, cap)) {
        HeapFree(GetProcessHeap(), 0, pointer_path);
        HeapFree(GetProcessHeap(), 0, exe_dir);
        return 1;
      }
    }
    HeapFree(GetProcessHeap(), 0, pointer_path);
  }

  static const LPCWSTR candidates[] = {
    L"..\\..\\..\\..\\..\\..\\HeyBuddy.exe",
    L"..\\..\\..\\..\\..\\..\\DeepSeek Harness.exe",
    L"..\\..\\..\\..\\..\\..\\electron.exe",
    L"..\\..\\..\\..\\..\\electron\\electron.exe",
  };
  for (size_t i = 0; i < sizeof(candidates) / sizeof(candidates[0]); i++) {
    if (resolve_relative(exe_dir, candidates[i], out, cap) && file_exists(out)) {
      HeapFree(GetProcessHeap(), 0, exe_dir);
      return 1;
    }
  }

  HeapFree(GetProcessHeap(), 0, exe_dir);
  return 0;
}

static LPCWSTR skip_argv0(LPCWSTR cmdline) {
  LPCWSTR p = cmdline;
  while (*p == L' ' || *p == L'\t') p++;
  if (*p == L'"') {
    p++;
    while (*p != L'\0' && *p != L'"') p++;
    if (*p == L'"') p++;
  } else {
    while (*p != L'\0' && *p != L' ' && *p != L'\t') p++;
  }
  return p;
}

int wmain(void) {
  LPWSTR electron_path = (LPWSTR)HeapAlloc(GetProcessHeap(), 0, MAX_LAUNCHER_PATH * sizeof(WCHAR));
  if (electron_path == NULL) return 127;

  if (!resolve_electron_executable(electron_path, MAX_LAUNCHER_PATH)) {
    HeapFree(GetProcessHeap(), 0, electron_path);
    write_stderr("desktop node launcher: could not locate Electron executable\n");
    return 127;
  }

  if (!SetEnvironmentVariableW(L"ELECTRON_RUN_AS_NODE", L"1")) {
    HeapFree(GetProcessHeap(), 0, electron_path);
    write_stderr("desktop node launcher: failed to set ELECTRON_RUN_AS_NODE\n");
    return 127;
  }

  SetConsoleCtrlHandler(NULL, TRUE);

  LPCWSTR tail = skip_argv0(GetCommandLineW());
  size_t exe_len = wlen(electron_path);
  size_t tail_len = wlen(tail);
  int need_space = (*tail != L'\0' && *tail != L' ' && *tail != L'\t') ? 1 : 0;
  size_t total = 1 + exe_len + 1 + (size_t)need_space + tail_len + 1;

  LPWSTR cmdline = (LPWSTR)HeapAlloc(GetProcessHeap(), 0, total * sizeof(WCHAR));
  if (cmdline == NULL) {
    HeapFree(GetProcessHeap(), 0, electron_path);
    return 127;
  }

  size_t pos = 0;
  cmdline[pos++] = L'"';
  CopyMemory(cmdline + pos, electron_path, exe_len * sizeof(WCHAR));
  pos += exe_len;
  cmdline[pos++] = L'"';
  if (need_space) cmdline[pos++] = L' ';
  CopyMemory(cmdline + pos, tail, (tail_len + 1) * sizeof(WCHAR));

  STARTUPINFOW si;
  ZeroMemory(&si, sizeof(si));
  si.cb = sizeof(si);
  PROCESS_INFORMATION pi;
  ZeroMemory(&pi, sizeof(pi));

  BOOL created = CreateProcessW(
    electron_path,
    cmdline,
    NULL,
    NULL,
    TRUE,
    0,
    NULL,
    NULL,
    &si,
    &pi
  );

  HeapFree(GetProcessHeap(), 0, cmdline);
  HeapFree(GetProcessHeap(), 0, electron_path);

  if (!created) {
    write_stderr("desktop node launcher: CreateProcessW failed for Electron executable\n");
    return 127;
  }

  WaitForSingleObject(pi.hProcess, INFINITE);
  DWORD exit_code = 1;
  GetExitCodeProcess(pi.hProcess, &exit_code);
  CloseHandle(pi.hProcess);
  CloseHandle(pi.hThread);
  return (int)exit_code;
}

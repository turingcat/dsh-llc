/*
 * dshw7.dll (plus dshkf.dll / dshpc.dll): Windows 8+ synchronization, RNG, and high-resolution time
 * entry points for Windows 7.
 *
 * Binaries built by current Rust (librsvg inside libvips, pnpm's reflink module, pydantic_core, ...)
 * or modern MSVC (koffi-win32-ia32) import WaitOnAddress/WakeByAddress* from
 * api-ms-win-core-synch-l1-2-0.dll, ProcessPrng from bcryptprimitives.dll, and/or
 * GetSystemTimePreciseAsFileTime from kernel32.dll; Windows 7 lacks these entry points.
 * PE imports are renamed to distinct per-module shim DLLs (`dshw7.dll`, `dshkf.dll`, `dshpc.dll`).
 * Every export calls the real API when the running Windows has it, so behavior on Windows 8+ is unchanged.
 */
#include <windows.h>

typedef BOOL(WINAPI *wait_on_address_fn)(volatile VOID *, PVOID, SIZE_T, DWORD);
typedef VOID(WINAPI *wake_by_address_fn)(PVOID);
typedef BOOL(WINAPI *process_prng_fn)(PBYTE, SIZE_T);
typedef BOOLEAN(WINAPI *rtl_gen_random_fn)(PVOID, ULONG);
typedef VOID(WINAPI *get_system_time_precise_fn)(LPFILETIME);

static INIT_ONCE resolve_once = INIT_ONCE_STATIC_INIT;
static wait_on_address_fn real_wait_on_address;
static wake_by_address_fn real_wake_by_address_single;
static wake_by_address_fn real_wake_by_address_all;
static process_prng_fn real_process_prng;
static rtl_gen_random_fn rtl_gen_random;
static get_system_time_precise_fn real_get_system_time_precise;

static BOOL CALLBACK resolve(PINIT_ONCE once, PVOID parameter, PVOID *context) {
  HMODULE synch, prng, advapi, kernel32;
  (void)once; (void)parameter; (void)context;
  kernel32 = GetModuleHandleW(L"kernel32.dll");
  if (kernel32 != NULL) {
    real_get_system_time_precise = (get_system_time_precise_fn)GetProcAddress(kernel32, "GetSystemTimePreciseAsFileTime");
  }
  /* Windows 8+ implements the synch-l1-2-0 address waits in KernelBase. */
  synch = GetModuleHandleW(L"kernelbase.dll");
  if (synch != NULL) {
    real_wait_on_address = (wait_on_address_fn)GetProcAddress(synch, "WaitOnAddress");
    real_wake_by_address_single = (wake_by_address_fn)GetProcAddress(synch, "WakeByAddressSingle");
    real_wake_by_address_all = (wake_by_address_fn)GetProcAddress(synch, "WakeByAddressAll");
  }
  if (real_wait_on_address == NULL || real_wake_by_address_single == NULL || real_wake_by_address_all == NULL) {
    real_wait_on_address = NULL;
    real_wake_by_address_single = NULL;
    real_wake_by_address_all = NULL;
  }
  prng = LoadLibraryExW(L"bcryptprimitives.dll", NULL, 0);
  if (prng != NULL) real_process_prng = (process_prng_fn)GetProcAddress(prng, "ProcessPrng");
  if (real_process_prng == NULL) {
    advapi = LoadLibraryExW(L"advapi32.dll", NULL, 0);
    if (advapi != NULL) rtl_gen_random = (rtl_gen_random_fn)GetProcAddress(advapi, "SystemFunction036");
  }
  return TRUE;
}

static void ensure_resolved(void) {
  InitOnceExecuteOnce(&resolve_once, resolve, NULL, NULL);
}

#define BUCKET_COUNT 256
static struct {
  SRWLOCK lock;
  CONDITION_VARIABLE changed;
} buckets[BUCKET_COUNT]; /* zero is SRWLOCK_INIT and CONDITION_VARIABLE_INIT */

static unsigned bucket_index(volatile VOID *address) {
  ULONG_PTR value = (ULONG_PTR)address;
  value ^= value >> 17;
#ifdef _WIN64
  value *= (ULONG_PTR)0x9E3779B97F4A7C15ull;
#else
  value *= (ULONG_PTR)0x9E3779B9u;
#endif
  return (unsigned)(value >> (sizeof(ULONG_PTR) * 8 - 8)) & (BUCKET_COUNT - 1);
}

static BOOL still_equal(volatile VOID *address, PVOID compare, SIZE_T size) {
  switch (size) {
    case 1: return *(volatile BYTE *)address == *(BYTE *)compare;
    case 2: return *(volatile WORD *)address == *(WORD *)compare;
    case 4: return *(volatile DWORD *)address == *(DWORD *)compare;
    default: return *(volatile DWORD64 *)address == *(DWORD64 *)compare;
  }
}

BOOL WINAPI DshWaitOnAddress(volatile VOID *address, PVOID compare, SIZE_T size, DWORD milliseconds) {
  unsigned index;
  BOOL woken = TRUE;
  ensure_resolved();
  if (real_wait_on_address != NULL) return real_wait_on_address(address, compare, size, milliseconds);
  if (size != 1 && size != 2 && size != 4 && size != 8) {
    SetLastError(ERROR_INVALID_PARAMETER);
    return FALSE;
  }
  index = bucket_index(address);
  AcquireSRWLockExclusive(&buckets[index].lock);
  if (still_equal(address, compare, size)) {
    /* FALSE with ERROR_TIMEOUT matches WaitOnAddress's timeout result. */
    woken = SleepConditionVariableSRW(&buckets[index].changed, &buckets[index].lock, milliseconds, 0);
  }
  ReleaseSRWLockExclusive(&buckets[index].lock);
  return woken;
}

static void wake_bucket(PVOID address) {
  unsigned index = bucket_index(address);
  AcquireSRWLockExclusive(&buckets[index].lock);
  WakeAllConditionVariable(&buckets[index].changed);
  ReleaseSRWLockExclusive(&buckets[index].lock);
}

VOID WINAPI DshWakeByAddressSingle(PVOID address) {
  ensure_resolved();
  if (real_wake_by_address_single != NULL) {
    real_wake_by_address_single(address);
    return;
  }
  wake_bucket(address);
}

VOID WINAPI DshWakeByAddressAll(PVOID address) {
  ensure_resolved();
  if (real_wake_by_address_all != NULL) {
    real_wake_by_address_all(address);
    return;
  }
  wake_bucket(address);
}

BOOL WINAPI DshProcessPrng(PBYTE data, SIZE_T length) {
  ensure_resolved();
  if (real_process_prng != NULL) return real_process_prng(data, length);
  while (length > 0) {
    ULONG chunk = length > 0x10000000 ? 0x10000000 : (ULONG)length;
    if (rtl_gen_random == NULL || !rtl_gen_random(data, chunk)) TerminateProcess(GetCurrentProcess(), ERROR_CRC);
    data += chunk;
    length -= chunk;
  }
  return TRUE;
}

VOID WINAPI DshGetSystemTimePreciseAsFileTime(LPFILETIME time) {
  ensure_resolved();
  if (real_get_system_time_precise != NULL) real_get_system_time_precise(time);
  else GetSystemTimeAsFileTime(time);
}

BOOL WINAPI DllMain(HINSTANCE instance, DWORD reason, LPVOID reserved) {
  (void)reserved;
  if (reason == DLL_PROCESS_ATTACH) DisableThreadLibraryCalls(instance);
  return TRUE;
}

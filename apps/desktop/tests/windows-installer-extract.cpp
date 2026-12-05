// Execute the production extraction supervisor with Win32 calls supplied by this fixture.
#include <cassert>
#include <cstdint>
#include <new>
#include <string>
#include <vector>

#define __declspec(value)
#define __cdecl
using DWORD = std::uint32_t;
using BOOL = int;
using SIZE_T = std::size_t;
using UINT_PTR = std::uintptr_t;
using HANDLE = void*;
using HWND = HANDLE;
using LPCWSTR = const wchar_t*;
using LPPROC_THREAD_ATTRIBUTE_LIST = void*;
constexpr BOOL TRUE = 1, FALSE = 0;
constexpr DWORD ERROR_SUCCESS = 0, ERROR_ACCESS_DENIED = 5, ERROR_NOT_ENOUGH_MEMORY = 8;
constexpr DWORD ERROR_GEN_FAILURE = 31, ERROR_BROKEN_PIPE = 109, ERROR_INVALID_PARAMETER = 87;
constexpr DWORD HANDLE_FLAG_INHERIT = 1, GENERIC_READ = 0x80000000, GENERIC_WRITE = 0x40000000;
constexpr DWORD FILE_SHARE_READ = 1, FILE_SHARE_WRITE = 2, CREATE_ALWAYS = 2, OPEN_EXISTING = 3;
constexpr DWORD FILE_ATTRIBUTE_NORMAL = 0x80, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
constexpr DWORD JobObjectExtendedLimitInformation = 9, PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 1;
constexpr DWORD PROC_THREAD_ATTRIBUTE_JOB_LIST = 2, STARTF_USESTDHANDLES = 0x100;
constexpr DWORD EXTENDED_STARTUPINFO_PRESENT = 0x80000, CREATE_NO_WINDOW = 0x08000000;
constexpr DWORD CREATE_SUSPENDED = 4, CREATE_BREAKAWAY_FROM_JOB = 0x01000000;
constexpr DWORD INFINITE = 0xffffffff, WAIT_OBJECT_0 = 0;
const HANDLE INVALID_HANDLE_VALUE = reinterpret_cast<HANDLE>(static_cast<std::intptr_t>(-1));
struct SECURITY_ATTRIBUTES { DWORD length; void* descriptor; BOOL inherit; };
struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION { struct { DWORD LimitFlags; } BasicLimitInformation; };
struct STARTUPINFOW { DWORD cb = 0, dwFlags = 0; HANDLE hStdInput = nullptr, hStdOutput = nullptr, hStdError = nullptr; };
struct STARTUPINFOEXW { STARTUPINFOW StartupInfo; LPPROC_THREAD_ATTRIBUTE_LIST lpAttributeList; };
struct PROCESS_INFORMATION { HANDLE hProcess = nullptr, hThread = nullptr; };

static bool jobAttribute = false, denyBreakaway = false, assignment = true, readFailure = false;
static bool resumeFailure = false;
static DWORD lastError = 0;
static unsigned nextHandle = 0;
static std::vector<DWORD> creationFlags;
static std::vector<std::string> events;
static HANDLE Handle(unsigned value) { return reinterpret_cast<HANDLE>(static_cast<UINT_PTR>(value)); }
static DWORD GetLastError() { return lastError; }
static BOOL CloseHandle(HANDLE) { return TRUE; }
static BOOL CreatePipe(HANDLE* input, HANDLE* output, SECURITY_ATTRIBUTES*, DWORD) {
    *input = Handle(++nextHandle); *output = Handle(++nextHandle); return TRUE;
}
static BOOL SetHandleInformation(HANDLE, DWORD, DWORD) { return TRUE; }
static HANDLE CreateFileW(LPCWSTR, DWORD, DWORD, SECURITY_ATTRIBUTES*, DWORD, DWORD, void*) { return Handle(++nextHandle); }
static HANDLE CreateJobObjectW(void*, void*) { return Handle(++nextHandle); }
static BOOL SetInformationJobObject(HANDLE, DWORD, void*, DWORD) { return TRUE; }
static BOOL InitializeProcThreadAttributeList(LPPROC_THREAD_ATTRIBUTE_LIST, DWORD, DWORD, SIZE_T* size) { *size = 32; return TRUE; }
static void DeleteProcThreadAttributeList(LPPROC_THREAD_ATTRIBUTE_LIST) {}
static BOOL UpdateProcThreadAttribute(LPPROC_THREAD_ATTRIBUTE_LIST, DWORD, DWORD attribute, void*, SIZE_T, void*, void*) {
    if (attribute == PROC_THREAD_ATTRIBUTE_HANDLE_LIST) return TRUE;
    lastError = ERROR_INVALID_PARAMETER;
    return jobAttribute ? TRUE : FALSE;
}
static BOOL CreateProcessW(LPCWSTR, wchar_t*, void*, void*, BOOL, DWORD flags, void*, void*, STARTUPINFOW*, PROCESS_INFORMATION* child) {
    creationFlags.push_back(flags);
    if (denyBreakaway && (flags & CREATE_BREAKAWAY_FROM_JOB)) { lastError = ERROR_ACCESS_DENIED; return FALSE; }
    child->hProcess = Handle(6); child->hThread = Handle(7); events.push_back("create"); return TRUE;
}
static BOOL AssignProcessToJobObject(HANDLE, HANDLE) { events.push_back("assign"); return assignment ? TRUE : FALSE; }
static DWORD ResumeThread(HANDLE) {
    events.push_back("resume");
    if (resumeFailure) { lastError = ERROR_GEN_FAILURE; return static_cast<DWORD>(-1); }
    return 0;
}
static BOOL ReadFile(HANDLE, void*, DWORD, DWORD*, void*) {
    lastError = readFailure ? ERROR_GEN_FAILURE : ERROR_BROKEN_PIPE; return FALSE;
}
static BOOL SetPropW(HWND, LPCWSTR, HANDLE) { return TRUE; }
static BOOL TerminateJobObject(HANDLE, DWORD) { events.push_back("terminate-job"); return TRUE; }
static BOOL TerminateProcess(HANDLE, DWORD) { events.push_back("terminate-process"); return TRUE; }
static DWORD WaitForSingleObject(HANDLE, DWORD) { events.push_back("wait"); return WAIT_OBJECT_0; }
static BOOL GetExitCodeProcess(HANDLE, DWORD* result) { *result = 0; return TRUE; }

#include "../installer/extract.h"

static void Reset() {
    jobAttribute = false; denyBreakaway = false; assignment = true; readFailure = false; resumeFailure = false;
    lastError = 0; nextHandle = 0; creationFlags.clear(); events.clear();
}
static int Extract() { return InstallerExtract(nullptr, L"7za.exe", L"app.7z", L"C:\\app", L"extract.log"); }
static std::size_t Event(const std::string& value) {
    for (std::size_t index = 0; index < events.size(); ++index) if (events[index] == value) return index;
    return events.size();
}
int main() {
    const DWORD base = EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW;
    Reset();
    assert(Extract() == 0);
    assert((creationFlags == std::vector<DWORD>{base | CREATE_SUSPENDED | CREATE_BREAKAWAY_FROM_JOB}));
    assert(Event("create") < Event("assign") && Event("assign") < Event("resume"));

    Reset(); denyBreakaway = true;
    assert(Extract() == 0);
    assert((creationFlags == std::vector<DWORD>{base | CREATE_SUSPENDED | CREATE_BREAKAWAY_FROM_JOB, base | CREATE_SUSPENDED}));

    Reset(); assignment = false; readFailure = true;
    assert(Extract() == -static_cast<int>(ERROR_GEN_FAILURE));
    assert(Event("terminate-process") < Event("wait"));
    assert(Event("terminate-job") == events.size());

    Reset(); resumeFailure = true;
    assert(Extract() == -static_cast<int>(ERROR_GEN_FAILURE));
    assert(Event("terminate-process") < events.size());

    Reset(); jobAttribute = true;
    assert(Extract() == 0);
    assert((creationFlags == std::vector<DWORD>{base}));
    assert(Event("assign") == events.size() && Event("resume") == events.size());

    Reset(); jobAttribute = true; readFailure = true;
    assert(Extract() == -static_cast<int>(ERROR_GEN_FAILURE));
    assert(Event("terminate-job") < Event("wait"));
    assert(Event("terminate-process") == events.size());
}

/*
 * The C compiler that Blood calls when it builds the service for a package of Windows. Blood always links the C runtime
 * as a DLL, of which `vcruntime140.dll` comes with Visual Studio's redistributable and not with Windows, and it accepts no
 * flag to change that. So this hands everything on to the real clang, with the runtime that is linked in instead.
 */
#define UNICODE
#define WIN32_LEAN_AND_MEAN
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>
#include <windows.h>

static const wchar_t *const SWAP[][2] = {
    {L"-fms-runtime-lib=dll", L"-fms-runtime-lib=static"},
    {L"/NODEFAULTLIB:libcmt", L"/NODEFAULTLIB:msvcrt"},
    {L"-lmsvcrt", L"-llibcmt"},
    {L"-lucrt", L"-llibucrt"},
    {L"-lvcruntime", L"-llibvcruntime"},
};

/* The rest of a command line after the name of the program, which may be quoted. */
static const wchar_t *rest(const wchar_t *line) {
    int quoted = 0;
    for (; *line && (quoted || (*line != L' ' && *line != L'\t')); line++)
        if (*line == L'"') quoted = !quoted;
    return line;
}

int main(void) {
    wchar_t clang[MAX_PATH];
    if (!SearchPathW(NULL, L"clang.exe", NULL, MAX_PATH, clang, NULL)) {
        fputs("clang.exe must be on PATH.\n", stderr);
        return 1;
    }
    const wchar_t *from = rest(GetCommandLineW());
    /* Each swap makes a text at most this much longer, and none is shorter than eight characters. */
    size_t room = wcslen(clang) + wcslen(from) * 2 + 8;
    wchar_t *line = malloc(room * sizeof *line);
    if (!line) return 1;
    size_t at = (size_t)swprintf(line, room, L"\"%ls\"", clang);
    while (*from) {
        size_t one = 0, count = sizeof SWAP / sizeof *SWAP;
        while (one < count && wcsncmp(from, SWAP[one][0], wcslen(SWAP[one][0]))) one++;
        if (one == count) {
            line[at++] = *from++;
        } else {
            wcscpy(line + at, SWAP[one][1]);
            at += wcslen(SWAP[one][1]);
            from += wcslen(SWAP[one][0]);
        }
    }
    line[at] = 0;
    STARTUPINFOW start = {.cb = sizeof start};
    PROCESS_INFORMATION child;
    if (!CreateProcessW(clang, line, NULL, NULL, TRUE, 0, NULL, NULL, &start, &child)) {
        fprintf(stderr, "clang.exe did not start: %lu.\n", GetLastError());
        return 1;
    }
    WaitForSingleObject(child.hProcess, INFINITE);
    DWORD code = 1;
    GetExitCodeProcess(child.hProcess, &code);
    return (int)code;
}

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>
#include <winioctl.h>

#include "os.h"

static int32_t failed_as(DWORD code) {
    switch (code) {
        case ERROR_SUCCESS: return 0;
        case ERROR_FILE_NOT_FOUND:
        case ERROR_PATH_NOT_FOUND:
        case ERROR_INVALID_DRIVE:
        case ERROR_BAD_NETPATH:
        case ERROR_BAD_NET_NAME:
        case ERROR_NOT_READY: return -F3_ENOENT;
        case ERROR_DIRECTORY: return -F3_ENOTDIR;
        case ERROR_FILE_EXISTS:
        case ERROR_ALREADY_EXISTS: return -F3_EEXIST;
        case ERROR_DIR_NOT_EMPTY: return -F3_ENOTEMPTY;
        case ERROR_CANT_RESOLVE_FILENAME: return -F3_ELOOP;
        case ERROR_FILENAME_EXCED_RANGE:
        case ERROR_BUFFER_OVERFLOW: return -F3_ENAMETOOLONG;
        /* So says Windows of a name that it cannot hold. */
        case ERROR_INVALID_NAME:
        case ERROR_BAD_PATHNAME: return -F3_ENOENT;
        case ERROR_NO_UNICODE_TRANSLATION: return -F3_EILSEQ;
        case ERROR_ACCESS_DENIED:
        case ERROR_PRIVILEGE_NOT_HELD:
        case ERROR_INVALID_OWNER: return -F3_EPERM;
        case ERROR_WRITE_PROTECT: return -F3_EROFS;
        case ERROR_SHARING_VIOLATION:
        case ERROR_LOCK_VIOLATION:
        case ERROR_USER_MAPPED_FILE:
        case ERROR_BUSY:
        case ERROR_DELETE_PENDING: return -F3_EBUSY;
        case ERROR_DISK_FULL:
        case ERROR_HANDLE_DISK_FULL: return -F3_ENOSPC;
        case ERROR_DISK_QUOTA_EXCEEDED:
        case ERROR_NOT_ENOUGH_QUOTA: return -F3_EDQUOT;
        case ERROR_TOO_MANY_LINKS: return -F3_EMLINK;
        case ERROR_INVALID_PARAMETER: return -F3_EINVAL;
        case ERROR_NOT_SUPPORTED:
        case ERROR_INVALID_FUNCTION:
        case ERROR_NOT_SAME_DEVICE:
        case ERROR_CALL_NOT_IMPLEMENTED: return -F3_ENOTSUP;
        default: return -(int32_t)(F3_OTHER + (code & 0xFFFF));
    }
}
static int32_t failed(void) {
    DWORD code = GetLastError();
    return code == ERROR_SUCCESS ? -F3_OTHER : failed_as(code);
}
static int32_t yes(BOOL given) {
    return given ? 0 : failed();
}

/* From here on a folder's path wants the long form, which skips every other rule for names. Files have 12 more. */
enum { LONG_FROM = 248 };
static wchar_t *wide(const char *path, const wchar_t *after) {
    int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, NULL, 0);
    if (size <= 0) return NULL;
    size_t more = 8 + (after ? wcslen(after) : 0);
    wchar_t *all = malloc(((size_t)size + more) * sizeof(wchar_t));
    if (!all) {
        SetLastError(ERROR_NOT_ENOUGH_MEMORY);
        return NULL;
    }
    wchar_t *at = all + 8;
    MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, at, size);
    for (wchar_t *one = at; *one; one++) if (*one == L'/') *one = L'\\';
    if (size - 1 >= LONG_FROM) {
        /* `\\server\share` becomes `\\?\UNC\server\share`. */
        const wchar_t *head = L"\\\\?\\";
        if (at[0] == L'\\' && at[1] == L'\\') {
            head = L"\\\\?\\UNC\\";
            at += 2;
        }
        at -= wcslen(head);
        wmemcpy(at, head, wcslen(head));
    }
    memmove(all, at, (wcslen(at) + 1) * sizeof(wchar_t));
    if (after) wcscat(all, after);
    return all;
}
static int64_t narrow(const wchar_t *text, uint8_t *out, size_t room) {
    int size = WideCharToMultiByte(CP_UTF8, 0, text, -1, NULL, 0, NULL, NULL);
    if (size <= 0) return failed();
    if ((size_t)size <= room) WideCharToMultiByte(CP_UTF8, 0, text, -1, (char *)out, size, NULL, NULL);
    else if ((size_t)size - 1 <= room) {
        char *whole = malloc((size_t)size);
        if (!whole) return -F3_OTHER;
        WideCharToMultiByte(CP_UTF8, 0, text, -1, whole, size, NULL, NULL);
        memcpy(out, whole, (size_t)size - 1);
        free(whole);
    }
    return size - 1;
}
#define WIDE(name, path)            \
    wchar_t *name = wide(path, NULL); \
    if (!name) return failed()

enum { SHARE = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE };
static HANDLE handle_of(int64_t handle) {
    return (HANDLE)(intptr_t)handle;
}

int64_t os_open(const char *path, int32_t how) {
    static const DWORD access[] = {GENERIC_READ, GENERIC_WRITE, GENERIC_READ | GENERIC_WRITE, GENERIC_READ | GENERIC_WRITE};
    /* Whoever adds to a file makes it privately first, which cannot be done in the same step. */
    static const DWORD make[] = {OPEN_EXISTING, CREATE_NEW, OPEN_EXISTING, OPEN_EXISTING};
    if (how < F3_HOW_READ || how > F3_HOW_ADD) return -F3_EINVAL;
    WIDE(name, path);
    DWORD flag = FILE_ATTRIBUTE_NORMAL | (how == F3_HOW_READ ? FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_SEQUENTIAL_SCAN : 0);
    HANDLE handle = CreateFileW(name, access[how], SHARE, NULL, make[how], flag, NULL);
    int64_t code = handle == INVALID_HANDLE_VALUE ? failed() : (int64_t)(intptr_t)handle;
    free(name);
    return code;
}
int32_t os_shut(int64_t handle) {
    return yes(CloseHandle(handle_of(handle)));
}
int64_t os_read(int64_t handle, uint64_t at, uint8_t *out, size_t room) {
    OVERLAPPED place = {0};
    place.Offset = (DWORD)at;
    place.OffsetHigh = (DWORD)(at >> 32);
    DWORD count = 0;
    if (ReadFile(handle_of(handle), out, room > 0x40000000 ? 0x40000000 : (DWORD)room, &count, &place)) return count;
    return GetLastError() == ERROR_HANDLE_EOF ? 0 : failed();
}
int32_t os_write(int64_t handle, uint64_t at, const uint8_t *byte, size_t size) {
    while (size > 0) {
        OVERLAPPED place = {0};
        place.Offset = (DWORD)at;
        place.OffsetHigh = (DWORD)(at >> 32);
        DWORD count = 0;
        if (!WriteFile(handle_of(handle), byte, size > 0x40000000 ? 0x40000000 : (DWORD)size, &count, &place)) return failed();
        byte += count;
        at += count;
        size -= count;
    }
    return 0;
}
int32_t os_sync(int64_t handle) {
    return yes(FlushFileBuffers(handle_of(handle)));
}
/* Windows promises nothing for folders, and a share or `C:\` may refuse. The content of each file is durable by itself. */
int32_t os_sync_folder(const char *path) {
    WIDE(name, path);
    HANDLE handle = CreateFileW(name, GENERIC_WRITE, SHARE, NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, NULL);
    free(name);
    if (handle == INVALID_HANDLE_VALUE) return 0;
    FlushFileBuffers(handle);
    CloseHandle(handle);
    return 0;
}

static int is_link(DWORD attribute, DWORD tag) {
    return (attribute & FILE_ATTRIBUTE_REPARSE_POINT) && (tag == IO_REPARSE_TAG_SYMLINK || tag == IO_REPARSE_TAG_MOUNT_POINT);
}
static int32_t kind_of(DWORD attribute, DWORD tag) {
    if (is_link(attribute, tag)) return F3_KIND_LINK;
    return attribute & FILE_ATTRIBUTE_DIRECTORY ? F3_KIND_FOLDER : F3_KIND_FILE;
}
static int32_t fill(HANDLE handle, int64_t *out, size_t room) {
    BY_HANDLE_FILE_INFORMATION found;
    FILE_ATTRIBUTE_TAG_INFO tag = {0};
    if (room < F3_LOOK_ALL) return -F3_EINVAL;
    if (GetFileType(handle) != FILE_TYPE_DISK) {
        memset(out, 0, F3_LOOK_ALL * sizeof(int64_t));
        out[F3_LOOK_KIND] = F3_KIND_REST;
        return 0;
    }
    if (!GetFileInformationByHandle(handle, &found)) return failed();
    if (found.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)
        GetFileInformationByHandleEx(handle, FileAttributeTagInfo, &tag, sizeof tag);
    uint64_t time = ((uint64_t)found.ftLastWriteTime.dwHighDateTime << 32) | found.ftLastWriteTime.dwLowDateTime;
    out[F3_LOOK_KIND] = kind_of(found.dwFileAttributes, tag.ReparseTag);
    out[F3_LOOK_SIZE] = (int64_t)(((uint64_t)found.nFileSizeHigh << 32) | found.nFileSizeLow);
    /* In steps of 100 ns since 1601. */
    out[F3_LOOK_TIME] = ((int64_t)time - 116444736000000000) * 100;
    out[F3_LOOK_ID] = (int64_t)(((uint64_t)found.nFileIndexHigh << 32) | found.nFileIndexLow);
    out[F3_LOOK_MODE] = found.dwFileAttributes & FILE_ATTRIBUTE_READONLY ? 0444 : 0666;
    out[F3_LOOK_DISK] = found.dwVolumeSerialNumber;
    return 0;
}
int32_t os_look(const char *path, int32_t follow, int64_t *out, size_t room) {
    WIDE(name, path);
    DWORD flag = FILE_FLAG_BACKUP_SEMANTICS | (follow ? 0 : FILE_FLAG_OPEN_REPARSE_POINT);
    HANDLE handle = CreateFileW(name, FILE_READ_ATTRIBUTES, SHARE, NULL, OPEN_EXISTING, flag, NULL);
    int32_t code = handle == INVALID_HANDLE_VALUE ? failed() : 0;
    free(name);
    if (code != 0) return code;
    code = fill(handle, out, room);
    CloseHandle(handle);
    return code;
}
int32_t os_look_open(int64_t handle, int64_t *out, size_t room) {
    return fill(handle_of(handle), out, room);
}

int32_t os_rename(const char *from, const char *to) {
    WIDE(old, from);
    wchar_t *name = wide(to, NULL);
    int32_t code = name ? yes(MoveFileExW(old, name, MOVEFILE_REPLACE_EXISTING)) : failed();
    free(old);
    free(name);
    return code;
}
int32_t os_link(const char *from, const char *to) {
    WIDE(old, from);
    wchar_t *name = wide(to, NULL);
    int32_t code = name ? yes(CreateHardLinkW(name, old, NULL)) : failed();
    free(old);
    free(name);
    return code;
}

/* `FileDispositionInfoEx`, which not every header names. */
#define DispositionEx ((FILE_INFO_BY_HANDLE_CLASS)21)
/* A name goes at once, also while somebody reads the file, and also when it is marked "read-only". */
static int32_t discard(const char *path, int folder) {
    WIDE(name, path);
    DWORD flag = FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS;
    HANDLE handle = CreateFileW(name, DELETE | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES, SHARE, NULL, OPEN_EXISTING, flag, NULL);
    if (handle == INVALID_HANDLE_VALUE) handle = CreateFileW(name, DELETE | FILE_READ_ATTRIBUTES, SHARE, NULL, OPEN_EXISTING, flag, NULL);
    int32_t code = handle == INVALID_HANDLE_VALUE ? failed() : 0;
    free(name);
    if (code != 0) return code;
    BY_HANDLE_FILE_INFORMATION found;
    if (!GetFileInformationByHandle(handle, &found)) code = failed();
    else {
        int is_folder = (found.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
        int leads = (found.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
        if (folder && !is_folder) code = -F3_ENOTDIR;
        else if (!folder && is_folder && !leads) code = -F3_EPERM;
    }
    if (code == 0) {
        FILE_DISPOSITION_INFO_EX modern = {FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS |
                                           FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE};
        if (!SetFileInformationByHandle(handle, DispositionEx, &modern, sizeof modern)) {
            DWORD why = GetLastError();
            if (why == ERROR_INVALID_PARAMETER || why == ERROR_NOT_SUPPORTED || why == ERROR_INVALID_FUNCTION) {
                /* A disk such as FAT knows only the old way. */
                FILE_BASIC_INFO basic = {0};
                basic.FileAttributes = found.dwFileAttributes & ~(DWORD)FILE_ATTRIBUTE_READONLY;
                if (basic.FileAttributes == 0) basic.FileAttributes = FILE_ATTRIBUTE_NORMAL;
                if (found.dwFileAttributes & FILE_ATTRIBUTE_READONLY) SetFileInformationByHandle(handle, FileBasicInfo, &basic, sizeof basic);
                FILE_DISPOSITION_INFO old = {TRUE};
                code = yes(SetFileInformationByHandle(handle, FileDispositionInfo, &old, sizeof old));
            } else code = failed_as(why);
        }
    }
    CloseHandle(handle);
    return code;
}
int32_t os_remove(const char *path) {
    return discard(path, 0);
}
int32_t os_remove_folder(const char *path) {
    return discard(path, 1);
}
int32_t os_make_folder(const char *path) {
    WIDE(name, path);
    int32_t code = yes(CreateDirectoryW(name, NULL));
    free(name);
    return code;
}
static int32_t set_frozen(const char *path, int frozen) {
    WIDE(name, path);
    DWORD attribute = GetFileAttributesW(name);
    int32_t code = attribute == INVALID_FILE_ATTRIBUTES ? failed() : 0;
    if (code == 0) {
        DWORD rest = attribute & ~(DWORD)(FILE_ATTRIBUTE_READONLY | FILE_ATTRIBUTE_NORMAL);
        if (frozen) rest |= FILE_ATTRIBUTE_READONLY;
        /* Zero stands for "no change". */
        code = yes(SetFileAttributesW(name, rest ? rest : FILE_ATTRIBUTE_NORMAL));
    }
    free(name);
    return code;
}
int32_t os_freeze(const char *path) {
    return set_frozen(path, 1);
}

int64_t os_names(const char *path, uint8_t *out, size_t room) {
    size_t size = strlen(path);
    int closed = size > 0 && (path[size - 1] == '\\' || path[size - 1] == '/');
    wchar_t *name = wide(path, closed ? L"*" : L"\\*");
    if (!name) return failed();
    WIN32_FIND_DATAW found;
    HANDLE search = FindFirstFileExW(name, FindExInfoBasic, &found, FindExSearchNameMatch, NULL, FIND_FIRST_EX_LARGE_FETCH);
    free(name);
    if (search == INVALID_HANDLE_VALUE) {
        /* The root of an empty disk has not even `.`. */
        if (GetLastError() == ERROR_FILE_NOT_FOUND) return 0;
        return failed();
    }
    size_t used = 0;
    int64_t code = 0;
    do {
        if (wcscmp(found.cFileName, L".") == 0 || wcscmp(found.cFileName, L"..") == 0) continue;
        size_t left = used + 1 < room ? room - used - 1 : 0;
        int64_t count = narrow(found.cFileName, left ? out + used + 1 : NULL, left);
        if (count < 0) {
            code = count;
            break;
        }
        if (used + (size_t)count + 2 <= room) {
            out[used] = (uint8_t)kind_of(found.dwFileAttributes, found.dwReserved0);
            out[used + 1 + (size_t)count] = 0;
        }
        used += (size_t)count + 2;
    } while (FindNextFileW(search, &found));
    if (code == 0 && GetLastError() != ERROR_NO_MORE_FILES) code = failed();
    FindClose(search);
    return code < 0 ? code : (int64_t)used;
}
int64_t os_real(const char *path, uint8_t *out, size_t room) {
    WIDE(name, path);
    HANDLE handle = CreateFileW(name, 0, SHARE, NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, NULL);
    int64_t code = handle == INVALID_HANDLE_VALUE ? failed() : 0;
    free(name);
    if (code != 0) return code;
    DWORD size = GetFinalPathNameByHandleW(handle, NULL, 0, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
    wchar_t *found = size ? malloc(((size_t)size + 1) * sizeof(wchar_t)) : NULL;
    if (!found || !GetFinalPathNameByHandleW(handle, found, size + 1, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS)) code = failed();
    CloseHandle(handle);
    if (code == 0) {
        wchar_t *at = found;
        if (wcsncmp(at, L"\\\\?\\UNC\\", 8) == 0) {
            at += 6;
            at[0] = L'\\';
        } else if (wcsncmp(at, L"\\\\?\\", 4) == 0) at += 4;
        code = narrow(at, out, room);
    }
    free(found);
    return code;
}
int64_t os_temporary(uint8_t *out, size_t room) {
    wchar_t found[MAX_PATH + 2];
    DWORD size = GetTempPathW(MAX_PATH + 1, found);
    if (size == 0 || size > MAX_PATH + 1) return size ? -F3_ENAMETOOLONG : failed();
    if (size > 3 && found[size - 1] == L'\\') found[size - 1] = 0;
    return narrow(found, out, room);
}
int64_t os_free(const char *path) {
    WIDE(name, path);
    ULARGE_INTEGER size;
    int32_t code = yes(GetDiskFreeSpaceExW(name, &size, NULL, NULL));
    free(name);
    return code != 0 ? code : size.QuadPart > INT64_MAX ? INT64_MAX : (int64_t)size.QuadPart;
}

/* This user, the system and the administrators. */
typedef struct {
    BYTE user[SECURITY_MAX_SID_SIZE], system[SECURITY_MAX_SID_SIZE], administrator[SECURITY_MAX_SID_SIZE];
    /* Windows names the group also when the program was started without its rights, and it owns the same files then. */
    int is_administrator;
} Account;
static BOOL CALLBACK learn(PINIT_ONCE once, PVOID out, PVOID *context) {
    (void)once, (void)context;
    Account *own = out;
    HANDLE token;
    DWORD size = SECURITY_MAX_SID_SIZE;
    if (!CreateWellKnownSid(WinLocalSystemSid, NULL, own->system, &size)) return FALSE;
    size = SECURITY_MAX_SID_SIZE;
    if (!CreateWellKnownSid(WinBuiltinAdministratorsSid, NULL, own->administrator, &size)) return FALSE;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return FALSE;
    BYTE room[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE];
    BOOL good = GetTokenInformation(token, TokenUser, room, sizeof room, &size) &&
                CopySid(SECURITY_MAX_SID_SIZE, own->user, ((TOKEN_USER *)room)->User.Sid);
    GetTokenInformation(token, TokenGroups, NULL, 0, &size);
    TOKEN_GROUPS *group = good ? malloc(size) : NULL;
    good = group && GetTokenInformation(token, TokenGroups, group, size, &size);
    for (DWORD i = 0; good && i < group->GroupCount; i++)
        if (EqualSid(group->Groups[i].Sid, own->administrator)) own->is_administrator = 1;
    free(group);
    CloseHandle(token);
    return good;
}
static const Account *account(void) {
    static INIT_ONCE once = INIT_ONCE_STATIC_INIT;
    static Account own;
    return InitOnceExecuteOnce(&once, learn, &own, NULL) ? &own : NULL;
}

/* An owner may change the list at any time, whatever is in it. */
static int is_trusted(const Account *own, PSID owner) {
    return owner && (EqualSid(owner, (PSID)own->user) || EqualSid(owner, (PSID)own->system) ||
                     (own->is_administrator && EqualSid(owner, (PSID)own->administrator)));
}
/*
 * Whether a list lets the user in and nobody else but the system, and stays that way: its owner is trusted, and the
 * folder above adds nothing to it. Anything unexpected counts as open, such as no list at all, which lets everybody in.
 */
static int is_closed(const Account *own, PSECURITY_DESCRIPTOR security, PSID owner, PACL list) {
    SECURITY_DESCRIPTOR_CONTROL control;
    DWORD revision;
    if (!list || !is_trusted(own, owner) || !GetSecurityDescriptorControl(security, &control, &revision) ||
        !(control & SE_DACL_PROTECTED))
        return 0;
    int holds_user = 0;
    for (DWORD i = 0; i < list->AceCount; i++) {
        ACE_HEADER *head;
        if (!GetAce(list, i, (void **)&head) || head->AceType != ACCESS_ALLOWED_ACE_TYPE) return 0;
        ACCESS_ALLOWED_ACE *one = (ACCESS_ALLOWED_ACE *)head;
        PSID who = (PSID)&one->SidStart;
        int is_user = EqualSid(who, (PSID)own->user);
        if (one->Mask != FILE_ALL_ACCESS || (!is_user && !EqualSid(who, (PSID)own->system))) return 0;
        if (is_user && !(head->AceFlags & INHERIT_ONLY_ACE)) holds_user = 1;
    }
    return holds_user;
}
enum { WANTED = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION };

/*
 * Lets this user and the system do everything and nobody else anything. `P` keeps the folder above from adding to it,
 * and `OICI` passes it on to everything in the folder.
 */
static PSECURITY_DESCRIPTOR private_list(const Account *own, int folder, int with_owner) {
    wchar_t *user, text[512];
    PSECURITY_DESCRIPTOR security = NULL;
    if (!ConvertSidToStringSidW((PSID)own->user, &user)) return NULL;
    const wchar_t *flag = folder ? L"OICI" : L"";
    _snwprintf(text, 511, L"%ls%lsD:P(A;%ls;FA;;;%ls)(A;%ls;FA;;;SY)", with_owner ? L"O:" : L"", with_owner ? user : L"", flag, user, flag);
    text[511] = 0;
    LocalFree(user);
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(text, SDDL_REVISION_1, &security, NULL)) return NULL;
    return security;
}
int32_t os_is_private(const char *path) {
    const Account *own = account();
    if (!own) return failed();
    WIDE(name, path);
    PSID owner;
    PACL list;
    PSECURITY_DESCRIPTOR security;
    DWORD code = GetNamedSecurityInfoW(name, SE_FILE_OBJECT, WANTED, &owner, NULL, &list, NULL, &security);
    free(name);
    if (code != ERROR_SUCCESS) return failed_as(code);
    int closed = is_closed(own, security, owner, list);
    LocalFree(security);
    return closed;
}
int32_t os_create_private(const char *path, int32_t folder) {
    const Account *own = account();
    if (!own) return failed();
    PSECURITY_DESCRIPTOR security = private_list(own, folder, 0);
    if (!security) return failed();
    wchar_t *name = wide(path, NULL);
    SECURITY_ATTRIBUTES option = {sizeof option, security, FALSE};
    int32_t code = 0;
    if (!name) code = failed();
    else if (folder) code = yes(CreateDirectoryW(name, &option));
    else {
        HANDLE handle = CreateFileW(name, GENERIC_WRITE, 0, &option, CREATE_NEW, 0, NULL);
        if (handle == INVALID_HANDLE_VALUE) code = failed();
        else CloseHandle(handle);
    }
    free(name);
    LocalFree(security);
    if (code != 0) return code;
    /* A disk that knows no owners, such as exFAT, makes it all the same. */
    int32_t closed = os_is_private(path);
    if (closed == 1) return 0;
    if (folder) os_remove_folder(path);
    else os_remove(path);
    return closed < 0 ? closed : -F3_OPEN;
}
/* What a folder holds already gets the same, apart from rights that it was given itself. */
int32_t os_close_private(const char *path, int32_t folder) {
    const Account *own = account();
    if (!own) return failed();
    /* The mark "read-only" is no right, and an app may have set it. */
    if (!folder) {
        int32_t code = set_frozen(path, 0);
        if (code != 0) return code;
    }
    WIDE(name, path);
    PSID owner;
    PACL list;
    PSECURITY_DESCRIPTOR now, wanted = private_list(own, folder, 1);
    DWORD code = wanted ? GetNamedSecurityInfoW(name, SE_FILE_OBJECT, WANTED, &owner, NULL, &list, NULL, &now) : GetLastError();
    if (code == ERROR_SUCCESS) {
        /* Only when it must be, since not everybody who may change the list may also take the file. */
        int trusted = is_trusted(own, owner);
        BOOL present, by_default;
        LocalFree(now);
        GetSecurityDescriptorDacl(wanted, &present, &list, &by_default);
        SECURITY_INFORMATION what = DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION;
        if (!trusted) what |= OWNER_SECURITY_INFORMATION;
        code = SetNamedSecurityInfoW(name, SE_FILE_OBJECT, what, trusted ? NULL : (PSID)own->user, NULL, list, NULL);
    }
    if (wanted) LocalFree(wanted);
    free(name);
    if (code != ERROR_SUCCESS) return failed_as(code);
    int32_t closed = os_is_private(path);
    return closed < 0 ? closed : closed == 1 ? 0 : -F3_OPEN;
}
/* Judges and reads through one handle, so nobody can exchange the file in between. */
int64_t os_read_private(const char *path, uint8_t *out, size_t room) {
    const Account *own = account();
    if (!own) return failed();
    WIDE(name, path);
    DWORD share = SHARE;
    HANDLE handle = CreateFileW(name, GENERIC_READ, share, NULL, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    int64_t code = handle == INVALID_HANDLE_VALUE ? failed() : 0;
    free(name);
    if (code != 0) return code;
    BY_HANDLE_FILE_INFORMATION found;
    PSID owner;
    PACL list;
    PSECURITY_DESCRIPTOR security;
    if (!GetFileInformationByHandle(handle, &found)) code = failed();
    else if (found.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) code = -F3_LINK;
    else {
        DWORD why = GetSecurityInfo(handle, SE_FILE_OBJECT, WANTED, &owner, NULL, &list, NULL, &security);
        if (why != ERROR_SUCCESS) code = failed_as(why);
        else {
            if (!is_closed(own, security, owner, list)) code = -F3_OPEN;
            LocalFree(security);
        }
    }
    size_t used = 0;
    while (code == 0 && used < room) {
        int64_t count = os_read((int64_t)(intptr_t)handle, used, out + used, room - used);
        if (count < 0) code = count;
        if (count <= 0) break;
        used += (size_t)count;
    }
    CloseHandle(handle);
    return code < 0 ? code : (int64_t)used;
}
int64_t os_user(uint8_t *out, size_t room) {
    const Account *own = account();
    wchar_t *user;
    if (!own || !ConvertSidToStringSidW((PSID)own->user, &user)) return failed();
    int64_t size = narrow(user, out, room);
    LocalFree(user);
    return size;
}

/* Works through a handle to the very file, so it never reaches another one that has taken the name. */
static int32_t mark(const char *path, int64_t *id, int restore) {
    WIDE(name, path);
    HANDLE handle = CreateFileW(name, FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES, SHARE, NULL, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    int32_t code = handle == INVALID_HANDLE_VALUE ? failed() : 0;
    free(name);
    if (code != 0) return code;
    BY_HANDLE_FILE_INFORMATION found;
    if (!GetFileInformationByHandle(handle, &found)) code = failed();
    else {
        /* FAT gives the number of a file to the next one in its place, so the time counts too. */
        int64_t now[4] = {found.dwVolumeSerialNumber, found.nFileIndexHigh, found.nFileIndexLow,
                          ((int64_t)found.ftCreationTime.dwHighDateTime << 32) | found.ftCreationTime.dwLowDateTime};
        /* Either stands for a file without a number of its own. */
        int numbered = !((now[1] == 0 && now[2] == 0) || (now[1] == 0xFFFFFFFF && now[2] == 0xFFFFFFFF));
        DWORD rest = found.dwFileAttributes & ~(DWORD)(FILE_ATTRIBUTE_READONLY | FILE_ATTRIBUTE_NORMAL);
        FILE_BASIC_INFO basic = {0};
        if (restore) {
            if (numbered && memcmp(now, id, sizeof now) == 0) {
                basic.FileAttributes = rest | FILE_ATTRIBUTE_READONLY;
                code = yes(SetFileInformationByHandle(handle, FileBasicInfo, &basic, sizeof basic));
            }
        } else if ((found.dwFileAttributes & FILE_ATTRIBUTE_READONLY) &&
                   !(found.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY))) {
            basic.FileAttributes = rest ? rest : FILE_ATTRIBUTE_NORMAL;
            code = yes(SetFileInformationByHandle(handle, FileBasicInfo, &basic, sizeof basic));
            memcpy(id, now, sizeof now);
            if (code == 0) code = numbered;
        }
    }
    CloseHandle(handle);
    return code;
}
int32_t os_take_mark(const char *path, int64_t *id, size_t room) {
    return room < 4 ? -F3_EINVAL : mark(path, id, 0);
}
int32_t os_restore_mark(const char *path, const int64_t *id, size_t room) {
    int64_t own[4];
    if (room < 4) return -F3_EINVAL;
    memcpy(own, id, sizeof own);
    return mark(path, own, 1);
}
int32_t os_foreign(const char *path) {
    static const char text[] = "[ZoneTransfer]\r\nZoneId=3\r\n";
    wchar_t *name = wide(path, L":Zone.Identifier");
    if (!name) return failed();
    HANDLE handle = CreateFileW(name, GENERIC_WRITE, SHARE, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    int32_t code = handle == INVALID_HANDLE_VALUE ? failed() : 0;
    free(name);
    if (code != 0) return code;
    code = os_write((int64_t)(intptr_t)handle, 0, (const uint8_t *)text, sizeof text - 1);
    if (code == 0) code = os_sync((int64_t)(intptr_t)handle);
    CloseHandle(handle);
    return code;
}
void os_nap(uint32_t millis) {
    Sleep(millis);
}

/* The time zones of Windows have names of their own. Its ICU, there since Windows 10 1903, knows those of `TZ`. */
typedef struct {
    void *(*open)(const wchar_t *, int32_t, const char *, int, int *);
    void (*set)(void *, double, int *);
    int32_t (*get)(const void *, int, int *);
} Icu;
enum { ICU_GREGORIAN = 1, ICU_ZONE = 15, ICU_SUMMER = 16 };
static Icu icu;
static INIT_ONCE icu_once = INIT_ONCE_STATIC_INIT;
static BOOL CALLBACK find_icu(PINIT_ONCE once, void *given, void **out) {
    (void)once, (void)given, (void)out;
    HMODULE library = LoadLibraryExW(L"icu.dll", NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!library) return TRUE;
    icu.set = (void (*)(void *, double, int *))(void *)GetProcAddress(library, "ucal_setMillis");
    icu.get = (int32_t (*)(const void *, int, int *))(void *)GetProcAddress(library, "ucal_get");
    if (icu.set && icu.get)
        icu.open = (void *(*)(const wchar_t *, int32_t, const char *, int, int *))(void *)GetProcAddress(library, "ucal_open");
    return TRUE;
}
int32_t os_zone(const char *name, int64_t milli) {
    static SRWLOCK lock = SRWLOCK_INIT;
    /* One calendar is kept, because a program asks for one zone only. */
    static void *calendar;
    static char held[64];
    int code = 0;
    if (strlen(name) >= sizeof held) return F3_ZONE_NONE;
    InitOnceExecuteOnce(&icu_once, find_icu, NULL, NULL);
    if (!icu.open) return F3_ZONE_NONE;
    AcquireSRWLockExclusive(&lock);
    if (!calendar || strcmp(held, name) != 0) {
        wchar_t zone[64];
        int size = MultiByteToWideChar(CP_UTF8, 0, name, -1, zone, 64);
        void *next = size > 0 ? icu.open(name[0] ? zone : NULL, name[0] ? size - 1 : 0, "en", ICU_GREGORIAN, &code) : NULL;
        if (!next || code > 0) {
            ReleaseSRWLockExclusive(&lock);
            return F3_ZONE_NONE;
        }
        calendar = next;
        strcpy(held, name);
    }
    icu.set(calendar, (double)milli, &code);
    int32_t ahead = icu.get(calendar, ICU_ZONE, &code) + icu.get(calendar, ICU_SUMMER, &code);
    ReleaseSRWLockExclusive(&lock);
    return code > 0 ? F3_ZONE_NONE : ahead / 1000;
}

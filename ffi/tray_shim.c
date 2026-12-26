#include "tray_shim.h"

#include <windows.h>
#include <shellapi.h>
#include <commctrl.h>
#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>

#define HQ_WM_TRAY_CALLBACK  (WM_APP + 0x41)
#define HQ_WM_TRAY_UPDATE    (WM_APP + 0x42)
#define HQ_WM_TRAY_WAKE_HOST (WM_APP + 0x48)

#define HQ_TRAY_UID          0x4851u
#define HQ_CMD_DASHBOARD     1001u
#define HQ_CMD_HUD           1002u
#define HQ_CMD_REFRESH       1003u
#define HQ_CMD_USD 1005u
#define HQ_CMD_QUIT          1004u

#define HQ_QUEUE_CAP         32u

typedef struct {
    CRITICAL_SECTION lock;
    bool lock_init;
    HANDLE thread;
    LONG init_state; // 0 pending, 1 ready, -1 abandoned
    HWND hwnd;
    HWND wake_hwnd;
    HICON icon;
    wchar_t tooltip[128];
    uint32_t vitality_pct;
    int32_t last_icon_tier;
    bool running;
    bool icon_added;
    uint32_t queue[HQ_QUEUE_CAP];
    uint32_t q_head;
    uint32_t q_tail;
} TrayState;

static TrayState g_tray = {0};
static UINT taskbar_created;
static DWORD ui_thread_id;
// The main window is destroyed when hidden. Only its placement survives.
static bool icon_pending = true;
static WINDOWPLACEMENT dashboard_placement;

// The Blood Win32 host waits for messages as well as frame and timer events.
static void hq_wake_ui(void) {
    PostThreadMessageW(ui_thread_id, WM_NULL, 0, 0);
}

// Worker only. A large refresh frees tens of thousands of small objects at
// once. Return unused heap segments after that burst, leaving live pages alone.
void hq_refresh_ready(uint64_t mapped_bytes) {
    hq_wake_ui();
    if (mapped_bytes >= 1024u * 1024u) {
        HEAP_OPTIMIZE_RESOURCES_INFORMATION opt = { HEAP_OPTIMIZE_RESOURCES_CURRENT_VERSION, 0 };
        (void)HeapSetInformation(GetProcessHeap(), HeapOptimizeResources, &opt, sizeof(opt));
    }
}

static void tray_push_action(uint32_t act) {
    if (!g_tray.lock_init) return;
    EnterCriticalSection(&g_tray.lock);
    uint32_t next = (g_tray.q_tail + 1u) % HQ_QUEUE_CAP;
    if (next != g_tray.q_head) {
        g_tray.queue[g_tray.q_tail] = act;
        g_tray.q_tail = next;
    }
    HWND wake = g_tray.wake_hwnd;
    LeaveCriticalSection(&g_tray.lock);
    hq_wake_ui();
    if (wake && IsWindow(wake)) {
        PostMessageW(wake, HQ_WM_TRAY_WAKE_HOST, (WPARAM)act, 0);
    }
}

// Procedural 32x32 RGBA DIB blood-drop icon (zero .ico resource bloat).
static HICON create_blood_drop_icon(uint32_t pct_remaining) {
    const int W = 32;
    const int H = 32;

    // Color choreography: crimson (#dc1f3a) default, amber (#e0ae57) at <=20%, arterial (#ff4258) at <=10%.
    uint8_t base_r = 0xDC, base_g = 0x1F, base_b = 0x3A;
    if (pct_remaining <= 10u) {
        base_r = 0xFF; base_g = 0x42; base_b = 0x58;
    } else if (pct_remaining <= 20u) {
        base_r = 0xE0; base_g = 0xAE; base_b = 0x57;
    }

    BITMAPV5HEADER bi;
    memset(&bi, 0, sizeof(bi));
    bi.bV5Size        = sizeof(bi);
    bi.bV5Width       = W;
    bi.bV5Height      = -H; // top-down
    bi.bV5Planes      = 1;
    bi.bV5BitCount    = 32;
    bi.bV5Compression = BI_BITFIELDS;
    bi.bV5RedMask     = 0x00FF0000u;
    bi.bV5GreenMask   = 0x0000FF00u;
    bi.bV5BlueMask    = 0x000000FFu;
    bi.bV5AlphaMask   = 0xFF000000u;

    void *bits = NULL;
    HDC hdc = GetDC(NULL);
    HBITMAP hColor = CreateDIBSection(hdc, (const BITMAPINFO *)&bi, DIB_RGB_COLORS, &bits, NULL, 0);
    ReleaseDC(NULL, hdc);
    if (!hColor || !bits) {
        if (hColor) DeleteObject(hColor);
        return NULL;
    }

    uint32_t *px = (uint32_t *)bits;
    for (int y = 0; y < H; y++) {
        float ny = ((float)y + 0.5f) / (float)H; // 0 = top, 1 = bottom
        for (int x = 0; x < W; x++) {
            float nx = (((float)x + 0.5f) / (float)W) * 2.0f - 1.0f; // -1..1
            // Smooth teardrop implicit shape:
            // Center of bottom bulb at ny=0.65, radius ~0.58; tapers cleanly to point at ny=0.08.
            float d = 1.0f;
            if (ny >= 0.08f && ny <= 0.94f) {
                float t = (ny - 0.08f) / 0.86f; // 0 at tip, 1 at base
                // Teardrop half-width profile: sin(pi * t^0.65)
                float hw = 0.62f * powf(sinf(3.14159265f * powf(t, 0.72f)), 0.85f);
                d = fabsf(nx) - hw;
            }
            // Anti-aliased alpha coverage over ~1.5 pixels
            float aa = 0.5f - d * 18.0f;
            if (aa < 0.0f) aa = 0.0f;
            if (aa > 1.0f) aa = 1.0f;

            uint8_t a = (uint8_t)(aa * 255.0f + 0.5f);
            // Subtle specular highlight on upper-left of drop
            float hx = nx + 0.16f;
            float hy = ny - 0.52f;
            float hdist = sqrtf(hx * hx + hy * hy);
            float spec = (hdist < 0.22f) ? (1.0f - hdist / 0.22f) * 0.45f : 0.0f;

            uint8_t r = (uint8_t)(base_r + (255 - base_r) * spec);
            uint8_t g = (uint8_t)(base_g + (255 - base_g) * spec);
            uint8_t b = (uint8_t)(base_b + (255 - base_b) * spec);

            px[y * W + x] = ((uint32_t)a << 24) | ((uint32_t)r << 16) | ((uint32_t)g << 8) | (uint32_t)b;
        }
    }

    HBITMAP hMask = CreateBitmap(W, H, 1, 1, NULL);
    ICONINFO ii;
    memset(&ii, 0, sizeof(ii));
    ii.fIcon    = TRUE;
    ii.hbmColor = hColor;
    ii.hbmMask  = hMask;
    HICON hIcon = CreateIconIndirect(&ii);

    DeleteObject(hColor);
    if (hMask) DeleteObject(hMask);
    return hIcon;
}

// Publish all menu inputs together so the tray thread sees one UI snapshot.
static volatile LONG menu_state;

void hq_tray_set_menu(uint32_t english, uint32_t dashboard, uint32_t hud, uint32_t usd) {
    LONG state = (english ? 1 : 0) | (dashboard ? 2 : 0) | (hud ? 4 : 0) | (usd ? 8 : 0);
    InterlockedExchange(&menu_state, state);
}

static void show_tray_menu(HWND hwnd) {
    HMENU menu = CreatePopupMenu();
    if (!menu) return;
    LONG state = InterlockedCompareExchange(&menu_state, 0, 0);
    bool en = (state & 1) != 0;
    bool dashboard = (state & 2) != 0;
    bool hud = (state & 4) != 0;
    AppendMenuW(menu, MF_STRING, HQ_CMD_DASHBOARD, en
        ? (dashboard ? L"Hide Dashboard" : L"Show Dashboard")
        : (dashboard ? L"隐藏主窗口" : L"显示主窗口"));
    AppendMenuW(menu, MF_STRING, HQ_CMD_HUD, en
        ? (hud ? L"Hide Mini HUD" : L"Show Mini HUD")
        : (hud ? L"隐藏悬浮条" : L"显示悬浮条"));
    AppendMenuW(menu, MF_STRING | ((state & 8) ? MF_CHECKED : 0), HQ_CMD_USD,
                en ? L"Codex API equivalent (USD)" : L"Codex API 等价美元");
    AppendMenuW(menu, MF_STRING, HQ_CMD_REFRESH, en ? L"Refresh Now" : L"立即刷新");
    AppendMenuW(menu, MF_SEPARATOR, 0, NULL);
    AppendMenuW(menu, MF_STRING, HQ_CMD_QUIT, en ? L"Quit" : L"退出");

    POINT pt;
    GetCursorPos(&pt);
    SetForegroundWindow(hwnd);
    UINT cmd = (UINT)TrackPopupMenu(
        menu, TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_NONOTIFY,
        pt.x, pt.y, 0, hwnd, NULL
    );
    DestroyMenu(menu);
    PostMessageW(hwnd, WM_NULL, 0, 0);

    switch (cmd) {
        case HQ_CMD_USD: tray_push_action(HQ_TRAY_ACT_USD); break;
        case HQ_CMD_DASHBOARD: tray_push_action(HQ_TRAY_ACT_TOGGLE_DASHBOARD); break;
        case HQ_CMD_HUD:       tray_push_action(HQ_TRAY_ACT_TOGGLE_HUD); break;
        case HQ_CMD_REFRESH:   tray_push_action(HQ_TRAY_ACT_REFRESH); break;
        case HQ_CMD_QUIT:      tray_push_action(HQ_TRAY_ACT_QUIT); break;
        default: break;
    }
}

static int32_t vitality_color_tier(uint32_t pct_remaining) {
    if (pct_remaining <= 10u) return 2;
    if (pct_remaining <= 20u) return 1;
    return 0;
}

static void apply_tray_notify(HWND hwnd, bool is_add) {
    NOTIFYICONDATAW nid;
    memset(&nid, 0, sizeof(nid));
    nid.cbSize           = sizeof(nid);
    nid.hWnd             = hwnd;
    nid.uID              = HQ_TRAY_UID;
    nid.uFlags           = NIF_MESSAGE | NIF_ICON | NIF_TIP;
    nid.uCallbackMessage = HQ_WM_TRAY_CALLBACK;

    EnterCriticalSection(&g_tray.lock);
    int32_t tier = vitality_color_tier(g_tray.vitality_pct);
    if (!g_tray.icon || tier != g_tray.last_icon_tier) {
        HICON new_icon = tier == 0 ? (HICON)LoadImageW(GetModuleHandleW(NULL),
            MAKEINTRESOURCEW(101), IMAGE_ICON, 32, 32, 0) : NULL;
        if (!new_icon) new_icon = create_blood_drop_icon(g_tray.vitality_pct);
        if (new_icon) {
            if (g_tray.icon) DestroyIcon(g_tray.icon);
            g_tray.icon = new_icon;
            g_tray.last_icon_tier = tier;
        }
    }
    nid.hIcon = g_tray.icon;
    wcsncpy_s(nid.szTip, 128, g_tray.tooltip, _TRUNCATE);
    LeaveCriticalSection(&g_tray.lock);

    if (is_add) {
        g_tray.icon_added = Shell_NotifyIconW(NIM_ADD, &nid) != FALSE;
    } else if (g_tray.icon_added) {
        Shell_NotifyIconW(NIM_MODIFY, &nid);
    }
}

static LRESULT CALLBACK tray_wnd_proc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    if (taskbar_created && msg == taskbar_created) {
        apply_tray_notify(hwnd, true);
        if (!g_tray.icon_added) SetTimer(hwnd, 1, 2000, NULL);
        return 0;
    }
    if (msg == WM_TIMER && wp == 1) {
        apply_tray_notify(hwnd, true);
        if (g_tray.icon_added) KillTimer(hwnd, 1);
        return 0;
    }
    if (msg == HQ_WM_TRAY_CALLBACK) {
        UINT ev = LOWORD(lp);
        if (ev == WM_LBUTTONUP) {
            tray_push_action(HQ_TRAY_ACT_TOGGLE_DASHBOARD);
        } else if (ev == WM_RBUTTONUP || ev == WM_CONTEXTMENU) {
            show_tray_menu(hwnd);
        }
        return 0;
    }
    if (msg == HQ_WM_TRAY_UPDATE) {
        apply_tray_notify(hwnd, false);
        return 0;
    }
    if (msg == WM_CLOSE) {
        if (g_tray.icon_added) {
            NOTIFYICONDATAW nid;
            memset(&nid, 0, sizeof(nid));
            nid.cbSize = sizeof(nid);
            nid.hWnd   = hwnd;
            nid.uID    = HQ_TRAY_UID;
            Shell_NotifyIconW(NIM_DELETE, &nid);
            g_tray.icon_added = false;
        }
        DestroyWindow(hwnd);
        return 0;
    }
    if (msg == WM_DESTROY) {
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

static DWORD WINAPI tray_thread_proc(LPVOID arg) {
    HANDLE ready = (HANDLE)arg;
    WNDCLASSEXW wc;
    memset(&wc, 0, sizeof(wc));
    wc.cbSize        = sizeof(wc);
    wc.lpfnWndProc   = tray_wnd_proc;
    wc.hInstance     = GetModuleHandleW(NULL);
    wc.lpszClassName = L"HemoQuotaTrayMsgWnd";
    RegisterClassExW(&wc);

    // Hidden top-level windows receive Explorer's TaskbarCreated broadcast.
    taskbar_created = RegisterWindowMessageW(L"TaskbarCreated");
    HWND hwnd = CreateWindowExW(
        WS_EX_TOOLWINDOW, wc.lpszClassName, L"", WS_POPUP,
        0, 0, 0, 0, NULL, NULL, wc.hInstance, NULL
    );
    g_tray.hwnd = hwnd;
    if (hwnd) {
        apply_tray_notify(hwnd, true);
    }
    LONG old_state = InterlockedCompareExchange(&g_tray.init_state, 1, 0);
    SetEvent(ready);
    CloseHandle(ready);
    if (old_state < 0 && hwnd) SendMessageW(hwnd, WM_CLOSE, 0, 0);

    if (!hwnd) return 1;

    MSG m;
    while (GetMessageW(&m, NULL, 0, 0) > 0) {
        TranslateMessage(&m);
        DispatchMessageW(&m);
    }

    if (g_tray.icon) {
        DestroyIcon(g_tray.icon);
        g_tray.icon = NULL;
    }
    g_tray.hwnd = NULL;
    return 0;
}

static void copy_tooltip_utf8(const uint8_t *ptr, size_t len) {
    if (!ptr || len == 0) {
        wcsncpy_s(g_tray.tooltip, 128, L"HemoQuota \u00B7 Codex 5h/7d", _TRUNCATE);
        return;
    }
    int n = MultiByteToWideChar(CP_UTF8, 0, (const char *)ptr, (int)(len > 256 ? 256 : len), g_tray.tooltip, 127);
    if (n <= 0) {
        wcsncpy_s(g_tray.tooltip, 128, L"HemoQuota \u00B7 Codex 5h/7d", _TRUNCATE);
    } else {
        g_tray.tooltip[n] = L'\0';
    }
}

int32_t hq_tray_init(const uint8_t *tooltip_ptr, size_t tooltip_len, uint64_t wake_hwnd) {
    if (g_tray.running) return 0;
    ui_thread_id = GetCurrentThreadId();
    MSG msg;
    PeekMessageW(&msg, NULL, WM_USER, WM_USER, PM_NOREMOVE);
    if (!g_tray.lock_init) {
        InitializeCriticalSection(&g_tray.lock);
        g_tray.lock_init = true;
    }
    EnterCriticalSection(&g_tray.lock);
    g_tray.wake_hwnd      = (HWND)(uintptr_t)wake_hwnd;
    g_tray.vitality_pct   = 100u;
    g_tray.last_icon_tier = -1;
    g_tray.q_head         = 0;
    g_tray.q_tail       = 0;
    copy_tooltip_utf8(tooltip_ptr, tooltip_len);
    LeaveCriticalSection(&g_tray.lock);

    HANDLE ready = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!ready) return -1;
    HANDLE signal = NULL;
    HANDLE process = GetCurrentProcess();
    if (!DuplicateHandle(process, ready, process, &signal, 0, FALSE, DUPLICATE_SAME_ACCESS)) {
        CloseHandle(ready);
        return -1;
    }
    InterlockedExchange(&g_tray.init_state, 0);
    g_tray.thread = CreateThread(NULL, 0, tray_thread_proc, signal, 0, NULL);
    if (!g_tray.thread) {
        CloseHandle(signal);
        CloseHandle(ready);
        return -1;
    }
    DWORD status = WaitForSingleObject(ready, 3000);
    CloseHandle(ready);
    if (status != WAIT_OBJECT_0 && InterlockedCompareExchange(&g_tray.init_state, -1, 0) == 0) {
        CloseHandle(g_tray.thread);
        g_tray.thread = NULL;
        return -2;
    }
    if (!g_tray.hwnd || !g_tray.icon_added) {
        if (g_tray.hwnd) PostMessageW(g_tray.hwnd, WM_CLOSE, 0, 0);
        WaitForSingleObject(g_tray.thread, 2000);
        CloseHandle(g_tray.thread);
        g_tray.thread = NULL;
        return -2;
    }
    g_tray.running = true;
    return 0;
}

int32_t hq_tray_set_tooltip(const uint8_t *tooltip_ptr, size_t tooltip_len) {
    if (!g_tray.running || !g_tray.hwnd) return -1;
    EnterCriticalSection(&g_tray.lock);
    copy_tooltip_utf8(tooltip_ptr, tooltip_len);
    LeaveCriticalSection(&g_tray.lock);
    PostMessageW(g_tray.hwnd, HQ_WM_TRAY_UPDATE, 0, 0);
    return 0;
}

int32_t hq_tray_set_vitality(uint32_t pct_remaining) {
    if (!g_tray.running || !g_tray.hwnd) return -1;
    if (pct_remaining > 100u) pct_remaining = 100u;
    bool tier_changed = false;
    EnterCriticalSection(&g_tray.lock);
    g_tray.vitality_pct = pct_remaining;
    tier_changed = (vitality_color_tier(pct_remaining) != g_tray.last_icon_tier);
    LeaveCriticalSection(&g_tray.lock);
    if (tier_changed) {
        PostMessageW(g_tray.hwnd, HQ_WM_TRAY_UPDATE, 0, 0);
    }
    return 0;
}

// The Blood Win32 shell translates one detent into 24 logical points.
// Accelerate standard wheel ticks while preserving fine trackpad input.
static LRESULT CALLBACK dashboard_scroll(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp,
                                         UINT_PTR id, DWORD_PTR data) {
    (void)data;
    if (msg == WM_MOUSEWHEEL && !(LOWORD(wp) & (MK_CONTROL | MK_SHIFT))) {
        int delta = (short)HIWORD(wp);
        if (delta % WHEEL_DELTA == 0 && delta >= -10922 && delta <= 10922)
            wp = MAKEWPARAM(LOWORD(wp), (WORD)(delta * 3));
    }
    if (msg == WM_DESTROY) {
        WINDOWPLACEMENT placement = {.length = sizeof(placement)};
        if (GetWindowPlacement(hwnd, &placement)) {
            placement.showCmd = placement.showCmd == SW_SHOWMAXIMIZED ||
                (placement.flags & WPF_RESTORETOMAXIMIZED) ? SW_SHOWMAXIMIZED : SW_SHOWNORMAL;
            placement.flags = 0;
            dashboard_placement = placement;
        }
    }
    if (msg == WM_NCDESTROY) {
        icon_pending = true;
        RemoveWindowSubclass(hwnd, dashboard_scroll, id);
    }
    return DefSubclassProc(hwnd, msg, wp, lp);
}

static BOOL CALLBACK set_dashboard_icon(HWND hwnd, LPARAM unused) {
    (void)unused;
    wchar_t title[32];
    GetWindowTextW(hwnd, title, 32);
    if (wcscmp(title, L"HemoQuota") != 0) return TRUE;
    SetWindowSubclass(hwnd, dashboard_scroll, 1, 0);
    if (dashboard_placement.length) SetWindowPlacement(hwnd, &dashboard_placement);
    HINSTANCE app = GetModuleHandleW(NULL);
    HICON large = (HICON)LoadImageW(app, MAKEINTRESOURCEW(101), IMAGE_ICON, 32, 32, LR_SHARED);
    HICON small = (HICON)LoadImageW(app, MAKEINTRESOURCEW(101), IMAGE_ICON, 16, 16, LR_SHARED);
    if (large) SendMessageW(hwnd, WM_SETICON, ICON_BIG, (LPARAM)large);
    if (small) SendMessageW(hwnd, WM_SETICON, ICON_SMALL, (LPARAM)small);
    return FALSE;
}

uint32_t hq_tray_poll_action(void) {
    if (icon_pending && (InterlockedCompareExchange(&menu_state, 0, 0) & 2)) {
        icon_pending = EnumThreadWindows(GetCurrentThreadId(), set_dashboard_icon, 0) != FALSE;
    }
    if (!g_tray.lock_init) return HQ_TRAY_ACT_NONE;
    uint32_t act = HQ_TRAY_ACT_NONE;
    EnterCriticalSection(&g_tray.lock);
    if (g_tray.q_head != g_tray.q_tail) {
        act = g_tray.queue[g_tray.q_head];
        g_tray.q_head = (g_tray.q_head + 1u) % HQ_QUEUE_CAP;
    }
    bool more = g_tray.q_head != g_tray.q_tail;
    LeaveCriticalSection(&g_tray.lock);
    if (more) hq_wake_ui();
    return act;
}

void hq_tray_shutdown(void) {
    if (!g_tray.running) return;
    if (g_tray.hwnd) {
        PostMessageW(g_tray.hwnd, WM_CLOSE, 0, 0);
    }
    if (g_tray.thread) {
        WaitForSingleObject(g_tray.thread, 3000);
        CloseHandle(g_tray.thread);
        g_tray.thread = NULL;
    }
    g_tray.running = false;
}

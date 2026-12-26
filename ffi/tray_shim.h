#ifndef HQ_TRAY_SHIM_H
#define HQ_TRAY_SHIM_H

#include <stddef.h>
#include <stdint.h>

enum {
    HQ_TRAY_ACT_USD = 5,
    HQ_TRAY_ACT_NONE             = 0,
    HQ_TRAY_ACT_TOGGLE_DASHBOARD = 1,
    HQ_TRAY_ACT_TOGGLE_HUD       = 2,
    HQ_TRAY_ACT_REFRESH          = 3,
    HQ_TRAY_ACT_QUIT             = 4,
};

// Initializes a hidden top-level Win32 window on a dedicated lightweight thread,
// installs Shell_NotifyIconW with the embedded icon or a procedural status drop,
// and handles left-click (toggle dashboard) + right-click context menu.
// Returns 0 on success, negative on error.
void hq_refresh_ready(uint64_t mapped_bytes);
#ifdef __APPLE__
void hq_wake_ui(void);
#endif
void hq_tray_set_menu(uint32_t english, uint32_t dashboard, uint32_t hud, uint32_t usd);
int32_t hq_tray_init(const uint8_t *tooltip_ptr, size_t tooltip_len, uint64_t wake_hwnd);

// Updates the tray icon tooltip (UTF-8, truncated safely to 127 WCHARs).
int32_t hq_tray_set_tooltip(const uint8_t *tooltip_ptr, size_t tooltip_len);

// Updates the tray icon vitality tint (0..100 remaining %: crimson/emerald -> amber -> critical pulse).
int32_t hq_tray_set_vitality(uint32_t pct_remaining);

// Non-blocking poll of queued tray actions (returns HQ_TRAY_ACT_* or 0 if empty).
uint32_t hq_tray_poll_action(void);

// Removes the tray icon, destroys GDI/Win32 resources, and joins the tray thread cleanly.
void hq_tray_shutdown(void);

#endif // HQ_TRAY_SHIM_H

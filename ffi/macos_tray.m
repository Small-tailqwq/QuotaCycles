// AppKit implementation of the same tray ABI as the Windows host.
// TraySys is confined to the UI thread. Only UiWake is shared with the scanner.
#import <AppKit/AppKit.h>
#import "tray_shim.h"

#include <stdbool.h>
#include <stdlib.h>

enum { HQActionCapacity = 32 };
typedef struct {
    uint32_t actions[HQActionCapacity];
    unsigned head, count;
} HQActions;

static void enqueue(HQActions *queue, uint32_t action) {
    if (queue->count == HQActionCapacity) {
        // Never lose a quit request to a burst of input.
        if (action != HQ_TRAY_ACT_QUIT) return;
        queue->count--;
    }
    queue->actions[(queue->head + queue->count) % HQActionCapacity] = action;
    queue->count++;
}

static uint32_t dequeue(HQActions *queue) {
    if (!queue->count) return HQ_TRAY_ACT_NONE;
    uint32_t result = queue->actions[queue->head];
    queue->head = (queue->head + 1) % HQActionCapacity;
    queue->count--;
    return result;
}

typedef struct {
    bool english, dashboard, hud, usd;
} HQMenuState;

// Published by Blood both before initialization and after each UI update.
static HQMenuState menuState;

static NSString *tooltip(const uint8_t *bytes, size_t count) {
    if (!bytes || !count) return @"HemoQuota";
    // Bound the read from the FFI slice. A long UTF-8 string can end mid-codepoint.
    size_t n = MIN(count, 512);
    NSString *text = nil;
    for (unsigned i = 0; !text && i < 4 && n > i; i++) {
        text = [[NSString alloc] initWithBytes:bytes length:n-i encoding:NSUTF8StringEncoding];
        if (count <= n) break;
    }
    if (!text.length) return @"HemoQuota";
    if (text.length > 127) {
        NSUInteger end = [text rangeOfComposedCharacterSequenceAtIndex:127].location;
        if (end == 0) return @"HemoQuota";
        return [text substringToIndex:end];
    }
    return text;
}

static unsigned vitalityTier(uint32_t remaining) {
    return remaining <= 10 ? 2 : remaining <= 20 ? 1 : 0;
}

static NSColor *rgb(unsigned hex) {
    return [NSColor colorWithSRGBRed:(hex >> 16) / 255.0
                               green:((hex >> 8) & 255) / 255.0
                                blue:(hex & 255) / 255.0
                               alpha:1];
}

// Render at the destination display scale using the original icon's 100-unit
// path. The pulse stays white even on the dimmed menu bar of a second display.
static NSImage *dropIcon(unsigned tier) {
    NSImage *icon = [NSImage imageWithSize:NSMakeSize(18, 18) flipped:YES
                           drawingHandler:^BOOL(NSRect rect) {
        [NSGraphicsContext saveGraphicsState];
        NSAffineTransform *scale = [NSAffineTransform transform];
        [scale scaleXBy:rect.size.width / 100.0 yBy:rect.size.height / 100.0];
        [scale concat];

        NSBezierPath *drop = [NSBezierPath bezierPath];
        [drop moveToPoint:NSMakePoint(50, 3)];
        [drop curveToPoint:NSMakePoint(11, 62) controlPoint1:NSMakePoint(40, 21) controlPoint2:NSMakePoint(11, 44)];
        [drop curveToPoint:NSMakePoint(89, 62) controlPoint1:NSMakePoint(11, 110) controlPoint2:NSMakePoint(89, 110)];
        [drop curveToPoint:NSMakePoint(50, 3) controlPoint1:NSMakePoint(89, 44) controlPoint2:NSMakePoint(60, 21)];
        [drop closePath];
        NSColor *top = rgb(tier == 2 ? 0xFF7968 : tier == 1 ? 0xFFCD62 : 0xFF4F60);
        NSColor *bottom = rgb(tier == 2 ? 0xFF2142 : tier == 1 ? 0xC57810 : 0xB00936);
        NSGradient *fill = [[NSGradient alloc] initWithStartingColor:top endingColor:bottom];
        [fill drawInBezierPath:drop angle:64];

        NSBezierPath *pulse = [NSBezierPath bezierPath];
        [pulse moveToPoint:NSMakePoint(23, 61)];
        [pulse lineToPoint:NSMakePoint(36, 61)];
        [pulse lineToPoint:NSMakePoint(45, 42)];
        [pulse lineToPoint:NSMakePoint(55, 76)];
        [pulse lineToPoint:NSMakePoint(63, 61)];
        [pulse lineToPoint:NSMakePoint(77, 61)];
        pulse.lineWidth = 7;
        pulse.lineJoinStyle = NSLineJoinStyleRound;
        pulse.lineCapStyle = NSLineCapStyleRound;
        [NSColor.whiteColor setStroke];
        [pulse stroke];
        [NSGraphicsContext restoreGraphicsState];
        return YES;
    }];
    icon.template = NO;
    return icon;
}

// 6 extends the Blood tray action enum on macOS. Keychain changes are local
// preferences; after changing them the scanner only needs a normal refresh.
enum { HQMacSettings = 6, HQMacKeychain = 7 };
static NSString *const HQKeychainPreference = @"HemoQuotaReadKeychain";
static HQActions actions;

// Blood forwards events that hit a native sibling of its Metal view. Limit the
// handle to the drop so the rest of the strip still routes to FocusDashboard.
@interface HQHUDHandle : NSView
@end

@implementation HQHUDHandle
- (BOOL)acceptsFirstMouse:(NSEvent *)event { (void)event; return YES; }
- (void)mouseDown:(NSEvent *)event { [self.window performWindowDragWithEvent:event]; }
- (void)resetCursorRects { [self addCursorRect:self.bounds cursor:NSCursor.openHandCursor]; }
@end

@interface HQStatusController : NSObject <NSApplicationDelegate>
@property(strong) NSStatusItem *item;
@property(copy) NSString *summary;
@property(strong) NSUserDefaults *preferences;
@property BOOL demo;
@property unsigned tier;
@property(weak) HQHUDHandle *handle;
@property(weak) id<NSApplicationDelegate> hostDelegate;
@property(strong) NSMenuItem *settingsItem;
@property(strong) NSMenuItem *quitItem;
@property(weak) id quitTarget;
@property SEL quitAction;
@property NSInteger quitTag;
- (void)updateHelp;
- (void)installHostActions:(NSNotification *)notification;
- (void)detachHostActions;
@end

static HQStatusController *tray;

@implementation HQStatusController

- (NSMenuItem *)addItem:(NSMenu *)menu title:(NSString *)title action:(NSInteger)tag key:(NSString *)key {
    NSMenuItem *item = [menu addItemWithTitle:title action:@selector(selectItem:) keyEquivalent:key];
    item.target = self;
    item.tag = tag;
    return item;
}

- (NSMenu *)buildMenu {
    NSMenu *menu = [[NSMenu alloc] initWithTitle:@"HemoQuota"];
    menu.autoenablesItems = NO;
    BOOL en = menuState.english;
    NSString *dashboard = menuState.dashboard
        ? (en ? @"Hide Dashboard" : @"隐藏主窗口")
        : (en ? @"Show Dashboard" : @"显示主窗口");
    NSString *hud = menuState.hud
        ? (en ? @"Hide Mini HUD" : @"隐藏悬浮条")
        : (en ? @"Show Mini HUD" : @"显示悬浮条");
    [self addItem:menu title:dashboard action:HQ_TRAY_ACT_TOGGLE_DASHBOARD key:@""];
    [self addItem:menu title:hud action:HQ_TRAY_ACT_TOGGLE_HUD key:@""];
    [menu addItem:NSMenuItem.separatorItem];
    NSMenuItem *unit = [self addItem:menu title:en ? @"Codex API Equivalent (USD)" : @"Codex API 等价美元"
                              action:HQ_TRAY_ACT_USD key:@""];
    unit.state = menuState.usd ? NSControlStateValueOn : NSControlStateValueOff;
    [self addItem:menu title:en ? @"Refresh Now" : @"立即刷新" action:HQ_TRAY_ACT_REFRESH key:@"r"];
    [menu addItem:NSMenuItem.separatorItem];
    NSMenuItem *keychain = [self addItem:menu title:en ? @"Use Keychain Logins" : @"使用钥匙串登录信息"
                                  action:HQMacKeychain key:@""];
    keychain.enabled = self.preferences != nil;
    keychain.state = [self.preferences boolForKey:HQKeychainPreference]
        ? NSControlStateValueOn : NSControlStateValueOff;
    keychain.toolTip = en ? @"Allow HemoQuota to read saved Codex and Claude Code logins from Keychain."
                          : @"允许 HemoQuota 从钥匙串读取已保存的 Codex 和 Claude Code 登录信息。";
    [self addItem:menu title:en ? @"Settings…" : @"设置…" action:HQMacSettings key:@","];
    [menu addItem:NSMenuItem.separatorItem];
    [self addItem:menu title:en ? @"Quit HemoQuota" : @"退出 HemoQuota" action:HQ_TRAY_ACT_QUIT key:@"q"];
    return menu;
}

- (void)sendAction:(uint32_t)action {
    enqueue(&actions, action);
    hq_wake_ui();
}

- (void)selectItem:(NSMenuItem *)sender {
    if (sender.tag == HQMacKeychain) {
        if (!self.preferences) return;
        [self.preferences setBool:sender.state != NSControlStateValueOn forKey:HQKeychainPreference];
        [self sendAction:HQ_TRAY_ACT_REFRESH];
    } else {
        if (sender.tag == HQMacSettings && menuState.dashboard) [self focusDashboard];
        [self sendAction:(uint32_t)sender.tag];
    }
}

- (BOOL)showMenu {
    NSStatusBarButton *button = self.item.button;
    if (!button) return NO;
    // Have AppKit track the menu against the status button. It must be detached
    // afterwards so that the primary click goes back to toggling the dashboard.
    self.item.menu = [self buildMenu];
    [button performClick:nil];
    self.item.menu = nil;
    return YES;
}

- (void)click:(NSStatusBarButton *)sender {
    (void)sender;
    NSEvent *event = NSApp.currentEvent;
    if (event.type == NSEventTypeRightMouseUp || (event.modifierFlags & NSEventModifierFlagControl)) {
        [self showMenu];
    } else if (menuState.dashboard && (NSApp.hidden || self.dashboard.isMiniaturized)) {
        [self focusDashboard];
    } else {
        [self sendAction:HQ_TRAY_ACT_TOGGLE_DASHBOARD];
    }
}

- (void)updateHelp {
    NSStatusBarButton *button = self.item.button;
    NSString *hint = menuState.english ? @"Control-click for settings and more"
                                       : @"按住 Control 键点按以查看设置和更多选项";
    button.toolTip = [NSString stringWithFormat:@"%@\n%@", self.summary, hint];
    button.accessibilityLabel = self.summary;
    button.accessibilityHelp = hint;
    NSString *name = menuState.english ? @"Show HemoQuota menu" : @"显示 HemoQuota 菜单";
    button.accessibilityCustomActions = @[
        [[NSAccessibilityCustomAction alloc] initWithName:name target:self selector:@selector(showMenu)]
    ];
    self.handle.toolTip = menuState.english ? @"Drag to move the mini HUD" : @"拖移悬浮条";
    self.settingsItem.title = menuState.english ? @"Settings…" : @"设置…";
}

- (NSWindow *)dashboard {
    for (NSWindow *window in NSApp.windows) {
        if ([window.title isEqualToString:@"HemoQuota"]) return window;
    }
    return nil;
}

- (void)focusDashboard {
    NSWindow *window = self.dashboard;
    if (!window) return;
    if (NSApp.hidden) [NSApp unhide:nil];
    if (window.isMiniaturized) [window deminiaturize:nil];
    [window makeKeyAndOrderFront:nil];
    [NSApp activate];
}

- (void)windowShown:(NSNotification *)notification {
    NSWindow *window = notification.object;
    if (window == self.handle.window || ![window.title isEqualToString:@"HemoQuota HUD"]) return;
    NSView *content = window.contentView;
    if (!content) return;
    HQHUDHandle *handle = [[HQHUDHandle alloc] initWithFrame:NSMakeRect(0, 0, 33, NSHeight(content.bounds))];
    handle.autoresizingMask = NSViewHeightSizable;
    [content addSubview:handle];
    self.handle = handle;
    [self updateHelp];
    if (!self.demo && [window setFrameUsingName:@"HemoQuotaHUD" force:YES]) {
        [window setFrameAutosaveName:@"HemoQuotaHUD"];
        return;
    }
    NSScreen *display = window.screen;
    NSRect screen = (display ? display : NSScreen.mainScreen).visibleFrame;
    [window setFrameTopLeftPoint:NSMakePoint(NSMaxX(screen) - NSWidth(window.frame) - 16,
                                             NSMaxY(screen) - 16)];
    if (!self.demo) [window setFrameAutosaveName:@"HemoQuotaHUD"];
}

// Blood v0.0.23 builds its main menu and forces a regular Dock application when
// opening the first window. Restore menu-bar policy only after that initialization.
// A real app quit must not be routed to the runner's window-close handler, which
// intentionally just hides the dashboard. Cmd-W continues to take that path.
- (void)installHostActions:(NSNotification *)notification {
    (void)notification;
    if (self.settingsItem) return;
    NSMenu *application = NSApp.mainMenu.itemArray.firstObject.submenu;
    if (!application) return;
    self.hostDelegate = NSApp.delegate;
    NSApp.delegate = self;
    [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];

    for (NSMenuItem *item in application.itemArray) {
        if (![item.keyEquivalent isEqualToString:@"q"]) continue;
        self.quitItem = item;
        self.quitTarget = item.target;
        self.quitAction = item.action;
        self.quitTag = item.tag;
        item.target = self;
        item.action = @selector(selectItem:);
        item.tag = HQ_TRAY_ACT_QUIT;
        break;
    }
    self.settingsItem = [application insertItemWithTitle:menuState.english ? @"Settings…" : @"设置…"
                                                  action:@selector(selectItem:) keyEquivalent:@"," atIndex:0];
    self.settingsItem.target = self;
    self.settingsItem.tag = HQMacSettings;
}

- (void)detachHostActions {
    [NSNotificationCenter.defaultCenter removeObserver:self];
    [self.handle removeFromSuperview];
    [self.settingsItem.menu removeItem:self.settingsItem];
    self.quitItem.target = self.quitTarget;
    self.quitItem.action = self.quitAction;
    self.quitItem.tag = self.quitTag;
    if (NSApp.delegate == self) NSApp.delegate = self.hostDelegate;
}

- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
    (void)sender;
    [self sendAction:HQ_TRAY_ACT_QUIT];
    // Blood pumps nextEventMatchingMask: itself; let its worker finish and exit.
    return NSTerminateCancel;
}

- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)visible {
    (void)sender;
    (void)visible;
    if (menuState.dashboard) [self focusDashboard];
    else [self sendAction:HQ_TRAY_ACT_TOGGLE_DASHBOARD];
    return NO;
}

- (BOOL)respondsToSelector:(SEL)selector {
    return [super respondsToSelector:selector] || [self.hostDelegate respondsToSelector:selector];
}

- (id)forwardingTargetForSelector:(SEL)selector {
    id host = self.hostDelegate;
    return [host respondsToSelector:selector] ? host : [super forwardingTargetForSelector:selector];
}
@end

// Match Blood's own sentinel. Creating and posting the event is always done on
// the main queue, so the scanner never touches AppKit or waits for menu tracking.
void hq_wake_ui(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            if (!NSApp) return;
            NSEvent *wake = [NSEvent otherEventWithType:NSEventTypeApplicationDefined
                                               location:NSZeroPoint modifierFlags:0 timestamp:0
                                           windowNumber:0 context:nil subtype:0 data1:0 data2:0];
            if (wake) [NSApp postEvent:wake atStart:NO];
        }
    });
}

void hq_refresh_ready(uint64_t mapped_bytes) {
    (void)mapped_bytes;
    hq_wake_ui();
}

void hq_tray_set_menu(uint32_t english, uint32_t dashboard, uint32_t hud, uint32_t usd) {
    if (!NSThread.isMainThread) return;
    bool languageChanged = menuState.english != (english != 0);
    menuState = (HQMenuState){ english != 0, dashboard != 0, hud != 0, usd != 0 };
    if (languageChanged && tray) {
        @autoreleasepool { [tray updateHelp]; }
    }
}

int32_t hq_tray_init(const uint8_t *bytes, size_t count, uint64_t wake_hwnd) {
    (void)wake_hwnd;
    if (!NSThread.isMainThread) return -1;
    if (tray) return 0;
    @autoreleasepool {
        // The Blood runner calls finishLaunching itself after installing its UI.
        [NSApplication sharedApplication];
        NSStatusBar *bar = NSStatusBar.systemStatusBar;
        NSStatusItem *item = [bar statusItemWithLength:NSSquareStatusItemLength];
        NSStatusBarButton *button = item.button;
        if (!button) {
            if (item) [bar removeStatusItem:item];
            return -2;
        }
        tray = [[HQStatusController alloc] init];
        tray.item = item;
        NSArray<NSString *> *args = NSProcessInfo.processInfo.arguments;
        tray.demo = [args containsObject:@"--demo"] || [args containsObject:@"--demo-usd"] ||
                    [args containsObject:@"--demo-ag-3p"] || [args containsObject:@"--demo-pins"] ||
                    [args containsObject:@"--demo-live-pins"];
        if (!tray.demo && !getenv("HEMOQUOTA_NO_KEYCHAIN")) {
            tray.preferences = NSUserDefaults.standardUserDefaults;
        }
        tray.summary = tooltip(bytes, count);
        button.image = dropIcon(0);
        button.target = tray;
        button.action = @selector(click:);
        [button sendActionOn:(NSEventMaskLeftMouseUp | NSEventMaskRightMouseUp)];
        [tray updateHelp];
        NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
        [center addObserver:tray selector:@selector(installHostActions:)
                       name:NSApplicationDidFinishLaunchingNotification object:NSApp];
        [center addObserver:tray selector:@selector(windowShown:)
                       name:NSWindowDidBecomeKeyNotification object:nil];
        [center addObserver:tray selector:@selector(windowShown:)
                       name:NSWindowDidChangeOcclusionStateNotification object:nil];
        return 0;
    }
}

int32_t hq_tray_set_tooltip(const uint8_t *bytes, size_t count) {
    if (!NSThread.isMainThread || !tray) return -1;
    @autoreleasepool {
        NSString *summary = tooltip(bytes, count);
        if (![tray.summary isEqualToString:summary]) {
            tray.summary = summary;
            [tray updateHelp];
        }
    }
    return 0;
}

int32_t hq_tray_set_vitality(uint32_t remaining) {
    if (!NSThread.isMainThread || !tray) return -1;
    unsigned tier = vitalityTier(remaining);
    if (tray.tier != tier) {
        @autoreleasepool {
            tray.item.button.image = dropIcon(tier);
            tray.tier = tier;
        }
    }
    return 0;
}

uint32_t hq_tray_poll_action(void) {
    if (!NSThread.isMainThread || !tray) return HQ_TRAY_ACT_NONE;
    // Command-line launches can defer the finish-launch notification until a
    // launch Apple event arrives. The runner has installed its menu by turn one.
    if (!tray.settingsItem && NSApp.mainMenu) {
        @autoreleasepool { [tray installHostActions:nil]; }
    }
    uint32_t action = dequeue(&actions);
    if (actions.count) hq_wake_ui();
    return action;
}

void hq_tray_shutdown(void) {
    if (!NSThread.isMainThread || !tray) return;
    @autoreleasepool {
        [tray detachHostActions];
        [NSStatusBar.systemStatusBar removeStatusItem:tray.item];
        tray = nil;
        actions = (HQActions){0};
    }
}

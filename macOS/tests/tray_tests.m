// Compile this test in isolation. The test includes the implementation so private
// menu callbacks and state can be exercised without exposing test-only FFI symbols.
// Run without arguments on CI. --appkit --demo additionally requires WindowServer.
#import "../../ffi/macos_tray.m"
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static void testActions(void) {
    HQActions q = {0};
    assert(dequeue(&q) == HQ_TRAY_ACT_NONE);
    for (int n = 0; n < 100; n++) {
        enqueue(&q, HQ_TRAY_ACT_TOGGLE_DASHBOARD);
        enqueue(&q, HQ_TRAY_ACT_USD);
        enqueue(&q, HQMacSettings);
        assert(dequeue(&q) == HQ_TRAY_ACT_TOGGLE_DASHBOARD);
        assert(dequeue(&q) == HQ_TRAY_ACT_USD);
        assert(dequeue(&q) == HQMacSettings);
        assert(dequeue(&q) == HQ_TRAY_ACT_NONE);
    }
    for (int n = 0; n < 50; n++) enqueue(&q, HQ_TRAY_ACT_REFRESH);
    enqueue(&q, HQ_TRAY_ACT_QUIT);
    assert(q.count == HQActionCapacity);
    for (int n = 0; n < HQActionCapacity - 1; n++) assert(dequeue(&q) == HQ_TRAY_ACT_REFRESH);
    assert(dequeue(&q) == HQ_TRAY_ACT_QUIT);
    assert(dequeue(&q) == HQ_TRAY_ACT_NONE);
}

static void testTooltip(void) {
    assert([tooltip(NULL, 42) isEqualToString:@"HemoQuota"]);
    assert([tooltip((const uint8_t *)"\xff", 1) isEqualToString:@"HemoQuota"]);
    NSString *zh = @"HemoQuota · 5h 剩余 62%";
    assert([tooltip((const uint8_t *)zh.UTF8String, strlen(zh.UTF8String)) isEqualToString:zh]);
    NSMutableString *longTip = [NSMutableString string];
    for (int n = 0; n < 126; n++) [longTip appendString:@"a"];
    [longTip appendString:@"🩸"];
    for (int n = 0; n < 300; n++) [longTip appendString:@"血"];
    // Byte limit falls in a three-byte code point. UTF-16 limit splits the emoji.
    NSString *shortTip = tooltip((const uint8_t *)longTip.UTF8String, strlen(longTip.UTF8String));
    assert(shortTip.length == 126);
    assert([shortTip isEqualToString:[longTip substringToIndex:126]]);
}

static void testIcon(void) {
    // Rendering through a bitmap context also works without WindowServer.
    NSMutableSet<NSData *> *variants = [NSMutableSet set];
    for (unsigned tier = 0; tier < 3; tier++) {
        NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc]
            initWithBitmapDataPlanes:NULL pixelsWide:36 pixelsHigh:36 bitsPerSample:8 samplesPerPixel:4
            hasAlpha:YES isPlanar:NO colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:0 bitsPerPixel:0];
        [NSGraphicsContext saveGraphicsState];
        NSGraphicsContext.currentContext = [NSGraphicsContext graphicsContextWithBitmapImageRep:bitmap];
        NSRect rect = NSMakeRect(0, 0, 36, 36);
        NSRectFillUsingOperation(rect, NSCompositingOperationClear);
        [dropIcon(tier) drawInRect:rect];
        [NSGraphicsContext restoreGraphicsState];
        assert([bitmap colorAtX:0 y:0].alphaComponent == 0);
        assert([bitmap colorAtX:18 y:18].alphaComponent > 0.95);
        [variants addObject:[NSData dataWithBytes:bitmap.bitmapData length:bitmap.bytesPerPlane]];
    }
    assert(variants.count == 3);
}

// This test never reads or writes the application preferences or Keychain.
@interface HQFakeDefaults : NSUserDefaults
@property BOOL enabled;
@end
@implementation HQFakeDefaults
- (BOOL)boolForKey:(NSString *)key {
    assert([key isEqualToString:@"HemoQuotaReadKeychain"]);
    return self.enabled;
}
- (void)setBool:(BOOL)value forKey:(NSString *)key {
    assert([key isEqualToString:@"HemoQuotaReadKeychain"]);
    self.enabled = value;
}
@end

@interface HQTestShell : NSObject <NSApplicationDelegate>
- (void)oldQuit:(id)sender;
@end
@implementation HQTestShell
- (void)oldQuit:(id)sender {
    (void)sender;
    assert(!"Command-Q went to the close-window handler");
}
@end

static void checkShortcut(NSMenu *menu, NSString *key, unsigned short code, uint32_t expected) {
    NSEvent *keyDown = [NSEvent keyEventWithType:NSEventTypeKeyDown location:NSZeroPoint
                                   modifierFlags:NSEventModifierFlagCommand timestamp:0 windowNumber:0
                                         context:nil characters:key charactersIgnoringModifiers:key
                                       isARepeat:NO keyCode:code];
    assert([menu performKeyEquivalent:keyDown]);
    assert(hq_tray_poll_action() == expected);
}

// Exercise the actual right-click menu without manufacturing global input.
static void testMenuTracking(void) {
    __block BOOL began = NO;
    id observer = [NSNotificationCenter.defaultCenter
        addObserverForName:NSMenuDidBeginTrackingNotification object:nil queue:nil
        usingBlock:^(NSNotification *n) {
            if (n.object == tray.item.menu) began = YES;
        }];
    NSTimer *cancel = [NSTimer timerWithTimeInterval:0.15 repeats:NO block:^(NSTimer *timer) {
        (void)timer;
        [tray.item.menu cancelTrackingWithoutAnimation];
    }];
    [NSRunLoop.mainRunLoop addTimer:cancel forMode:NSRunLoopCommonModes];
    assert([tray showMenu]);
    [cancel invalidate];
    [NSNotificationCenter.defaultCenter removeObserver:observer];
    assert(began && tray.item.menu == nil);
    assert(hq_tray_poll_action() == HQ_TRAY_ACT_NONE);
    [tray.item.button performClick:nil];
    assert(hq_tray_poll_action() == HQ_TRAY_ACT_TOGGLE_DASHBOARD);
}

static void testAppKit(void) {
    assert([NSProcessInfo.processInfo.arguments containsObject:@"--demo"]);
    hq_tray_set_menu(1, 0, 1, 1);
    assert(hq_tray_init((const uint8_t *)"demo", 4, 0) == 0);
    assert(hq_tray_init(NULL, 0, 0) == 0);
    assert(tray.demo && tray.item.button && tray.preferences == nil);

    // Mirror Blood's native application setup, without opening a dashboard.
    HQTestShell *shell = [[HQTestShell alloc] init];
    NSApp.delegate = shell;
    NSApp.mainMenu = [[NSMenu alloc] init];
    NSMenuItem *root = [NSApp.mainMenu addItemWithTitle:@"HemoQuota" action:NULL keyEquivalent:@""];
    NSMenu *app = [[NSMenu alloc] initWithTitle:@"HemoQuota"];
    [NSApp.mainMenu setSubmenu:app forItem:root];
    NSMenuItem *quit = [app addItemWithTitle:@"Quit HemoQuota" action:@selector(oldQuit:) keyEquivalent:@"q"];
    quit.target = shell;
    [NSApp finishLaunching];
    assert(hq_tray_poll_action() == HQ_TRAY_ACT_NONE);
    assert(NSApp.delegate == tray);
    assert(NSApp.activationPolicy == NSApplicationActivationPolicyAccessory);

    NSImage *red = tray.item.button.image;
    assert(red.TIFFRepresentation.length > 0);
    assert(hq_tray_set_vitality(32) == 0 && red == tray.item.button.image);
    assert(hq_tray_set_vitality(20) == 0 && red != tray.item.button.image);
    NSImage *amber = tray.item.button.image;
    assert(hq_tray_set_vitality(10) == 0 && amber != tray.item.button.image);
    assert(hq_tray_set_tooltip((const uint8_t *)"2h", 2) == 0);
    assert([tray.item.button.toolTip hasPrefix:@"2h"]);

    NSMenu *menu = [tray buildMenu];
    assert([[[menu itemWithTag:HQ_TRAY_ACT_TOGGLE_DASHBOARD] title] isEqualToString:@"Show Dashboard"]);
    assert([[[menu itemWithTag:HQ_TRAY_ACT_TOGGLE_HUD] title] isEqualToString:@"Hide Mini HUD"]);
    assert([menu itemWithTag:HQ_TRAY_ACT_USD].state == NSControlStateValueOn);
    assert(![menu itemWithTag:HQMacKeychain].enabled);
    [tray selectItem:[menu itemWithTag:HQMacKeychain]];
    assert(hq_tray_poll_action() == HQ_TRAY_ACT_NONE);
    [tray.item.button performClick:nil];
    assert(hq_tray_poll_action() == HQ_TRAY_ACT_TOGGLE_DASHBOARD);
    if ([NSProcessInfo.processInfo.arguments containsObject:@"--track"]) testMenuTracking();

    checkShortcut(app, @",", 43, HQMacSettings);
    checkShortcut(app, @"q", 12, HQ_TRAY_ACT_QUIT);
    checkShortcut(menu, @"r", 15, HQ_TRAY_ACT_REFRESH);
    hq_tray_set_menu(0, 1, 0, 0);
    menu = [tray buildMenu];
    assert([[[menu itemWithTag:HQ_TRAY_ACT_TOGGLE_DASHBOARD] title] isEqualToString:@"隐藏主窗口"]);
    assert([[[menu itemWithTag:HQ_TRAY_ACT_TOGGLE_HUD] title] isEqualToString:@"显示悬浮条"]);
    assert([menu itemWithTag:HQ_TRAY_ACT_USD].state == NSControlStateValueOff);
    assert([tray.settingsItem.title isEqualToString:@"设置…"]);

    HQFakeDefaults *prefs = [[HQFakeDefaults alloc] init];
    tray.preferences = prefs;
    tray.demo = NO;
    for (int i = 0; i < 2; i++) {
        NSMenuItem *keychain = [[tray buildMenu] itemWithTag:HQMacKeychain];
        assert(keychain.enabled && keychain.state == i);
        [tray selectItem:keychain];
        assert(prefs.enabled == !i);
        assert(hq_tray_poll_action() == HQ_TRAY_ACT_REFRESH);
    }
    tray.demo = YES;
    tray.preferences = nil;
    hq_tray_set_menu(1, 0, 1, 1);
    [NSApp.delegate applicationShouldHandleReopen:NSApp hasVisibleWindows:YES];
    assert(hq_tray_poll_action() == HQ_TRAY_ACT_TOGGLE_DASHBOARD);
    assert([NSApp.delegate applicationShouldTerminate:NSApp] == NSTerminateCancel);
    assert(hq_tray_poll_action() == HQ_TRAY_ACT_QUIT);

    NSPanel *hud = [[NSPanel alloc] initWithContentRect:NSMakeRect(0, 0, 312, 42)
                                             styleMask:NSWindowStyleMaskBorderless
                                               backing:NSBackingStoreBuffered defer:YES];
    hud.title = @"HemoQuota HUD";
    NSNotification *shown = [NSNotification notificationWithName:NSWindowDidBecomeKeyNotification object:hud];
    [tray windowShown:shown];
    [tray windowShown:shown];
    assert(tray.handle.window == hud);
    assert(NSWidth(tray.handle.frame) == 33);
    assert(hud.contentView.subviews.count == 1);

    while ([NSApp nextEventMatchingMask:NSEventMaskApplicationDefined untilDate:NSDate.distantPast
                                 inMode:NSDefaultRunLoopMode dequeue:YES]) {}
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 20 * NSEC_PER_MSEC),
                   dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        assert(hq_tray_set_vitality(0) == -1);
        assert(hq_tray_init(NULL, 0, 0) == -1);
        hq_refresh_ready(0);
    });
    NSEvent *wake = [NSApp nextEventMatchingMask:NSEventMaskApplicationDefined
                                       untilDate:[NSDate dateWithTimeIntervalSinceNow:2]
                                          inMode:NSDefaultRunLoopMode dequeue:YES];
    assert(wake != nil);

    hq_tray_shutdown();
    hq_tray_shutdown();
    assert(NSApp.delegate == shell && quit.target == shell && quit.action == @selector(oldQuit:));
    assert(hud.contentView.subviews.count == 0);
    assert(hq_tray_set_vitality(20) == -1 && hq_tray_set_tooltip(NULL, 0) == -1);

    // Relaunching in an already-initialized host must not duplicate commands.
    assert(hq_tray_init(NULL, 0, 0) == 0);
    assert(hq_tray_poll_action() == HQ_TRAY_ACT_NONE && NSApp.delegate == tray);
    assert(app.numberOfItems == 2);
    hq_tray_shutdown();
    assert(app.numberOfItems == 1 && NSApp.delegate == shell);
}

int main(void) {
    @autoreleasepool {
        testActions();
        testTooltip();
        testIcon();
        assert(vitalityTier(101) == 0 && vitalityTier(21) == 0);
        assert(vitalityTier(20) == 1 && vitalityTier(11) == 1);
        assert(vitalityTier(10) == 2 && vitalityTier(0) == 2);
        assert(hq_tray_poll_action() == HQ_TRAY_ACT_NONE);
        if ([NSProcessInfo.processInfo.arguments containsObject:@"--appkit"]) {
            alarm(10);
            testAppKit();
            alarm(0);
            puts("AppKit menu and wake tests passed");
        }
        puts("Tray tests passed");
    }
    return 0;
}

// Listen only while a user is measuring a Codex interval. No file contents
// cross the native boundary. The existing Blood worker handles incremental I/O.
#import <Foundation/Foundation.h>
#import <CoreServices/CoreServices.h>
#include "tray_shim.h"

static FSEventStreamRef stream;
static uint64_t generation;
static bool scheduled, dirty;

// All state is confined to the main queue. Coalesce a burst into one scan;
// a continuously appended rollout can still update about every two seconds.
static void noteChange(void) {
    if (!stream || scheduled || dirty) return;
    scheduled = true;
    uint64_t current = generation;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 1500 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        if (current != generation || !stream) return;
        scheduled = false;
        dirty = true;
        hq_refresh_ready(0);
    });
}

static void sessionChanged(ConstFSEventStreamRef source, void *context, size_t count, void *paths,
                           const FSEventStreamEventFlags flags[], const FSEventStreamEventId ids[]) {
    (void)context;
    (void)ids;
    if (source != stream) return;
    @autoreleasepool {
        NSArray<NSString *> *names = (__bridge NSArray *)paths;
        for (size_t i = 0; i < count; i++) {
            if (flags[i] & kFSEventStreamEventFlagMustScanSubDirs ||
                [names[i] hasSuffix:@".jsonl"] || [names[i] hasSuffix:@".jsonl.zst"]) {
                noteChange();
                return;
            }
        }
    }
}

static void stopMonitor(void) {
    generation++;
    scheduled = dirty = false;
    if (stream) {
        FSEventStreamStop(stream);
        FSEventStreamInvalidate(stream);
        FSEventStreamRelease(stream);
        stream = NULL;
    }
}

uint32_t hq_mac_watch_pins(const uint8_t *bytes, size_t length) {
    if (!NSThread.isMainThread) return 0;
    stopMonitor();
    if (!length || !bytes || length > 16384 || memchr(bytes, 0, length)) return 0;
    @autoreleasepool {
        NSString *home = [[NSString alloc] initWithBytes:bytes length:length encoding:NSUTF8StringEncoding];
        if (!home.isAbsolutePath) return 0;
        NSMutableArray<NSString *> *roots = [NSMutableArray array];
        for (NSString *name in @[@"sessions", @"archived_sessions", @"session-cleanup-archive"]) {
            NSString *root = [home stringByAppendingPathComponent:name];
            [roots addObject:root.stringByResolvingSymlinksInPath];
        }
        stream = FSEventStreamCreate(NULL, sessionChanged, NULL, (__bridge CFArrayRef)roots,
            kFSEventStreamEventIdSinceNow, 0.5,
            kFSEventStreamCreateFlagUseCFTypes | kFSEventStreamCreateFlagFileEvents);
        if (!stream) return 0;
        FSEventStreamSetDispatchQueue(stream, dispatch_get_main_queue());
        if (!FSEventStreamStart(stream)) {
            FSEventStreamInvalidate(stream);
            FSEventStreamRelease(stream);
            stream = NULL;
            return 0;
        }
        // Cover changes between the sampled percentage and starting this stream.
        noteChange();
        return 1;
    }
}

uint32_t hq_mac_take_pin_change(void) {
    if (!NSThread.isMainThread || !dirty) return 0;
    dirty = false;
    return 1;
}

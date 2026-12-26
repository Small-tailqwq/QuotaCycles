// Integration test: only temporary session filenames, no app, login or network.
#import <Foundation/Foundation.h>
#include <assert.h>
#include <stdio.h>
#import "../../ffi/macos_live.m"

static unsigned wakes;
void hq_refresh_ready(uint64_t mapped_bytes) {
    (void)mapped_bytes;
    ++wakes;
}

static void pump(double seconds) {
    [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:seconds]];
}

static void expectChange(void) {
    NSDate *limit = [NSDate dateWithTimeIntervalSinceNow:8];
    while (!hq_mac_take_pin_change()) {
        assert(limit.timeIntervalSinceNow > 0);
        pump(0.05);
    }
    assert(!hq_mac_take_pin_change());
}

int main(void) {
    @autoreleasepool {
        assert(!hq_mac_watch_pins(NULL, 0));
        assert(!hq_mac_watch_pins((const uint8_t *)"relative", 8));
        NSFileManager *fm = NSFileManager.defaultManager;
        NSString *base = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
        NSString *dir = [base stringByAppendingPathComponent:@"sessions"];
        assert([fm createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil]);
        NSString *log = [dir stringByAppendingPathComponent:@"sample.jsonl"];
        NSString *other = [dir stringByAppendingPathComponent:@"unrelated.txt"];
        assert(hq_mac_watch_pins((const uint8_t *)base.UTF8String, strlen(base.UTF8String)));
        expectChange(); // First scan closes the small gap during stream startup.
        unsigned before = wakes;
        assert([@"ignored" writeToFile:other atomically:NO encoding:NSUTF8StringEncoding error:nil]);
        pump(2.5);
        assert(wakes == before && !hq_mac_take_pin_change());
        for (int i=0;i<10;++i)
            assert([@"{}\n" writeToFile:log atomically:NO encoding:NSUTF8StringEncoding error:nil]);
        expectChange();
        assert(wakes == before + 1);
        before = wakes;
        // A delayed callback in flight must not leak into another measurement.
        noteChange();
        assert(!hq_mac_watch_pins(NULL, 0));
        assert([@"{}\n" writeToFile:log atomically:NO encoding:NSUTF8StringEncoding error:nil]);
        pump(2.5);
        assert(wakes == before && !hq_mac_take_pin_change());
        assert([fm removeItemAtPath:base error:nil]);
        puts("Live pin file monitoring tests passed");
    }
}

// No real Keychain items or preferences are read or modified.
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#import <LocalAuthentication/LocalAuthentication.h>
#include <assert.h>

static BOOL userEnabled = NO;
@interface DemoPreferences : NSObject
+ (instancetype)standardUserDefaults;
- (BOOL)boolForKey:(NSString *)key;
@end
@implementation DemoPreferences
+ (instancetype)standardUserDefaults { return [DemoPreferences new]; }
- (BOOL)boolForKey:(NSString *)key {
    assert([key isEqualToString:@"HemoQuotaReadKeychain"]);
    return userEnabled;
}
@end

@interface DemoContext : NSObject
@property BOOL interactionNotAllowed;
@end
@implementation DemoContext
@end

static int lookups;
static BOOL interactive;
static NSDictionary *sample;
static NSString *service, *account;
static OSStatus fakeLookup(CFDictionaryRef raw, CFTypeRef *result) {
    lookups++;
    NSDictionary *query = (__bridge NSDictionary *)raw;
    assert([query[(__bridge id)kSecAttrService] isEqualToString:service]);
    assert([query[(__bridge id)kSecClass] isEqual:(__bridge id)kSecClassGenericPassword]);
    assert([query[(__bridge id)kSecMatchLimit] isEqual:(__bridge id)kSecMatchLimitOne]);
    DemoContext *context = query[(__bridge id)kSecUseAuthenticationContext];
    assert(context && interactive != context.interactionNotAllowed);
    if (![query[(__bridge id)kSecAttrAccount] isEqualToString:account]) return errSecItemNotFound;
    if (!sample) return errSecAuthFailed;
    *result = CFBridgingRetain([NSJSONSerialization dataWithJSONObject:sample options:0 error:NULL]);
    return errSecSuccess;
}
#define NSUserDefaults DemoPreferences
#define LAContext DemoContext
#define SecItemCopyMatching fakeLookup
#import "../../ffi/macos_platform.m"

int main(void) {
    @autoreleasepool {
        unsetenv("HEMOQUOTA_NO_KEYCHAIN");
        const uint8_t *codex = (const uint8_t *)"/Users/test/.codex";
        size_t length = strlen((const char *)codex);
        uint8_t buffer[1024] = {0};
        service = @"Codex Auth";
        account = @"cli|d446e73b91d0fe9e";
        sample = @{@"tokens":@{@"access_token":@"synthetic", @"refresh_token":@"unused"},
                   @"account_id":@"sample", @"other":@"unused"};
        assert(!hq_mac_login(1, 1, codex, length, buffer, sizeof(buffer)));
        userEnabled = YES;
        setenv("HEMOQUOTA_NO_KEYCHAIN", "1", 1);
        assert(!hq_mac_login(1, 1, codex, length, buffer, sizeof(buffer)));
        unsetenv("HEMOQUOTA_NO_KEYCHAIN");
        assert(!hq_mac_login(3, 1, NULL, 0, buffer, sizeof(buffer)));
        assert(!hq_mac_login(1, 1, NULL, 0, buffer, sizeof(buffer)));
        assert(lookups == 0);
        uint64_t n = hq_mac_login(1, 0, codex, length, buffer, sizeof(buffer));
        assert(n && lookups == 1 && !strstr((char *)buffer, "unused"));
        assert(strstr((char *)buffer, "synthetic") && strstr((char *)buffer, "sample"));
        assert(!hq_mac_login(1, 0, codex, length, buffer, 1));

        service = @"Claude Code-credentials";
        account = @"claude-code-user";
        sample = @{@"claudeAiOauth":@{@"accessToken":@"demo", @"expiresAt":@123,
                                     @"refreshToken":@"unused"}, @"mcpOAuth":@"unused"};
        interactive = YES;
        memset(buffer, 0, sizeof(buffer));
        n = hq_mac_login(2, 1, NULL, 0, buffer, sizeof(buffer));
        assert(n && lookups == 3 && !strstr((char *)buffer, "unused"));
        assert(strstr((char *)buffer, "demo") && strstr((char *)buffer, "123"));

        const char *work = "/Users/test/.claude-work";
        account = NSUserName();
        service = @"Claude Code-credentials-03abf0ee";
        assert(hq_mac_login(2, 1, (const uint8_t *)work, strlen(work), buffer, sizeof(buffer)));
        assert(lookups == 5);
        service = @"Claude Code-credentials";
        account = @"claude-code-user";
        sample = nil;
        assert(!hq_mac_login(2, 1, NULL, 0, buffer, sizeof(buffer)) && lookups == 6);
        sample = @{@"claudeAiOauth":@{@"accessToken":@123}};
        assert(!hq_mac_login(2, 1, NULL, 0, buffer, sizeof(buffer)));
        assert(!usageFields([@"[]" dataUsingEncoding:NSUTF8StringEncoding], 1));
        puts("Keychain selection, opt-in, prompt policy and field filtering passed");
    }
}

// The app never writes provider credentials. Return only the fields used by
// the existing Blood parsers, never the whole Keychain item or a refresh token.
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <CommonCrypto/CommonDigest.h>
#include <sys/stat.h>

uint32_t hq_mac_prepare(void) {
    // Config and the ledger are local to this user. This affects only this process.
    umask(0077);
    @autoreleasepool {
        return [NSLocale.preferredLanguages.firstObject hasPrefix:@"zh"] ? 1 : 0;
    }
}

static NSString *pathDigest(NSString *path, unsigned count) {
    NSData *data = [path dataUsingEncoding:NSUTF8StringEncoding];
    unsigned char bytes[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(data.bytes, (CC_LONG)data.length, bytes);
    NSMutableString *s = [NSMutableString stringWithCapacity:count * 2];
    for (unsigned i = 0; i < count; i++) [s appendFormat:@"%02x", bytes[i]];
    return s;
}

enum { HQCodex = 1, HQClaude = 2 };

static NSDictionary *loginQuery(uint32_t provider, NSString *path, NSString *account) {
    NSString *service;
    if (provider == HQCodex) {
        // Codex CLI's DirectKeyringAuthStorage uses the canonical CODEX_HOME.
        if (!path.isAbsolutePath) return nil;
        NSString *home = path.stringByResolvingSymlinksInPath;
        service = @"Codex Auth";
        account = [@"cli|" stringByAppendingString:pathDigest(home, 8)];
    } else if (provider == HQClaude) {
        // Explicit CLAUDE_CONFIG_DIR profiles use a separate service. Never
        // fall through to a different profile if that service is absent.
        service = @"Claude Code-credentials";
        if (path.length) service = [service stringByAppendingFormat:@"-%@",
            pathDigest(path.precomposedStringWithCanonicalMapping, 4)];
    } else return nil;
    if (!account.length) return nil;
    return @{ (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
              (__bridge id)kSecAttrService: service, (__bridge id)kSecAttrAccount: account,
              (__bridge id)kSecMatchLimit: (__bridge id)kSecMatchLimitOne,
              (__bridge id)kSecReturnData: @YES };
}

static NSData *usageFields(NSData *data, uint32_t provider) {
    if (![data isKindOfClass:NSData.class] || !data.length || data.length > 1024 * 1024) return nil;
    id object = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
    if (![object isKindOfClass:NSDictionary.class]) return nil;
    BOOL codex = provider == HQCodex;
    NSString *key = codex ? @"tokens" : @"claudeAiOauth";
    NSDictionary *login = object[key];
    if (![login isKindOfClass:NSDictionary.class]) return nil;
    NSString *token = login[codex ? @"access_token" : @"accessToken"];
    if (![token isKindOfClass:NSString.class] || !token.length) return nil;
    NSMutableDictionary *fields = [NSMutableDictionary dictionary];
    NSArray *names = codex ? @[@"access_token", @"account_id", @"id_token"]
                           : @[@"accessToken", @"rateLimitTier", @"subscriptionType"];
    for (NSString *name in names) {
        if ([login[name] isKindOfClass:NSString.class]) fields[name] = login[name];
    }
    if (codex && !fields[@"account_id"] && [object[@"account_id"] isKindOfClass:NSString.class])
        fields[@"account_id"] = object[@"account_id"];
    if (!codex && [login[@"expiresAt"] isKindOfClass:NSNumber.class])
        fields[@"expiresAt"] = login[@"expiresAt"];
    return [NSJSONSerialization dataWithJSONObject:@{key: fields} options:0 error:NULL];
}

// Called on the service worker. Restrict queries to the two CLI services,
// require opt-in and never prompt during a scheduled refresh.
uint64_t hq_mac_login(uint32_t provider, uint32_t manual, const uint8_t *dir, size_t length,
                      uint8_t *out, size_t capacity) {
    if (!out || !capacity || length > 16384 || (!dir && length) || getenv("HEMOQUOTA_NO_KEYCHAIN")) return 0;
    @autoreleasepool {
        if (![NSUserDefaults.standardUserDefaults boolForKey:@"HemoQuotaReadKeychain"]) return 0;
        NSString *path = length ? [[NSString alloc] initWithBytes:dir length:length encoding:NSUTF8StringEncoding] : @"";
        if (!path) return 0;
        NSArray *accounts = provider == HQClaude ? @[@"claude-code-user", NSUserName()] : @[@""];
        for (NSString *account in accounts) {
            NSMutableDictionary *query = [loginQuery(provider, path, account) mutableCopy];
            if (!query) return 0;
            LAContext *context = [[LAContext alloc] init];
            context.interactionNotAllowed = !manual;
            query[(__bridge id)kSecUseAuthenticationContext] = context;
            CFTypeRef found = NULL;
            OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &found);
            NSData *value = CFBridgingRelease(found);
            if (status == errSecItemNotFound) continue;
            if (status != errSecSuccess) return 0;
            NSData *json = usageFields(value, provider);
            if (!json.length || json.length > capacity) return 0;
            memcpy(out, json.bytes, json.length);
            return json.length;
        }
    }
    return 0;
}

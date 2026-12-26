// macOS implementation of the Blood HttpClient ABI. CFNetwork supplies system
// proxy policy. A fresh libcurl handle per request enforces that policy without
// using shell commands, on-disk caches, or ambient proxy environment variables.
#include "winhttp_shim.h"
#import <Foundation/Foundation.h>
#import <CFNetwork/CFNetwork.h>
#include <arpa/inet.h>
#include <curl/curl.h>
#include <signal.h>
#include <sys/socket.h>

static NSString *ascii_text(const uint8_t *bytes, size_t length, size_t limit) {
    if (!bytes || length == 0 || length > limit || memchr(bytes, 0, length)) return nil;
    return [[NSString alloc] initWithBytes:bytes length:length encoding:NSASCIIStringEncoding];
}

static BOOL visible_ascii(NSString *text) {
    for (NSUInteger i = 0; i < text.length; i++) {
        unichar ch = [text characterAtIndex:i];
        if (ch < 33 || ch > 126) return NO;
    }
    return text.length > 0;
}

static NSString *trim(NSString *text) {
    return [text stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
}

static int32_t write_proxy(NSString *proxy, uint8_t *out, size_t capacity, uint64_t *length) {
    if (!proxy.length || !out || proxy.length > capacity) return HQ_HTTP_ERR_PROXY_REQUIRED;
    memcpy(out, proxy.UTF8String, proxy.length); // Only ASCII host:port pairs reach here.
    *length = proxy.length;
    return HQ_HTTP_OK;
}

static BOOL local_host(NSString *host) {
    return [host isEqualToString:@"127.0.0.1"] || [host isEqualToString:@"localhost"] ||
           [host isEqualToString:@"[::1]"];
}

// Also used by the unchanged Blood proxy parser tests and diagnostics.
int32_t hq_parse_loopback_proxy(const uint8_t *raw, size_t count, uint8_t *out, size_t capacity,
                                uint64_t *length) {
    if (!length) return HQ_HTTP_ERR_BAD_ARG;
    *length = 0;
    @autoreleasepool {
        NSString *input = ascii_text(raw, count, 4096).lowercaseString;
        NSCharacterSet *separators = [NSCharacterSet characterSetWithCharactersInString:@";,"];
        NSString *best = nil;
        int priority = 0;
        for (NSString *part in [input componentsSeparatedByCharactersInSet:separators]) {
            NSString *value = trim(part);
            int rank = 2;
            if ([value hasPrefix:@"https="]) { rank = 3; value = trim([value substringFromIndex:6]); }
            else if ([value hasPrefix:@"http="])  { rank = 1; value = trim([value substringFromIndex:5]); }
            if (rank <= priority) continue;
            if ([value hasPrefix:@"proxy "]) value = trim([value substringFromIndex:6]);
            else if ([value hasPrefix:@"http://"]) value = [value substringFromIndex:7];
            else if ([value hasPrefix:@"https://"]) value = [value substringFromIndex:8];
            if ([value hasSuffix:@"/"]) value = [value substringToIndex:value.length - 1];
            NSRange colon = [value rangeOfString:@":" options:NSBackwardsSearch];
            if (colon.location == NSNotFound || !local_host([value substringToIndex:colon.location])) continue;
            NSString *port = [value substringFromIndex:NSMaxRange(colon)];
            if (!port.length || port.length > 5 ||
                [port rangeOfCharacterFromSet:NSCharacterSet.decimalDigitCharacterSet.invertedSet].location != NSNotFound ||
                port.integerValue < 1 || port.integerValue > 65535) continue;
            best = value;
            priority = rank;
        }
        return write_proxy(best, out, capacity, length);
    }
}

// The URL is matched again at the network boundary, even if a user-supplied
// chatgpt_base_url passes the higher-level allowlist. Rebuild the destination
// from known components so two different URL parsers cannot disagree.
static NSURL *provider_url(const uint8_t *bytes, size_t count) {
    NSString *raw = ascii_text(bytes, count, 1024);
    if (!visible_ascii(raw) || ![raw.lowercaseString hasPrefix:@"https://"]) return nil;
    NSRange slash = [raw rangeOfString:@"/" options:0 range:NSMakeRange(8, raw.length - 8)];
    if (slash.location == NSNotFound) return nil;
    NSString *host = [[raw substringWithRange:NSMakeRange(8, slash.location - 8)] lowercaseString];
    if ([host hasSuffix:@":443"]) host = [host substringToIndex:host.length - 4];
    NSString *path = [raw substringFromIndex:slash.location];
    if ([host isEqualToString:@"chatgpt.com"] || [host isEqualToString:@"chat.openai.com"]) {
        if (![@[@"/backend-api/wham/usage", @"/backend-api/wham/rate-limit-reset-credits",
                @"/api/codex/usage", @"/api/codex/rate-limit-reset-credits"] containsObject:path]) return nil;
    } else if (![host isEqualToString:@"api.anthropic.com"] || ![path isEqualToString:@"/api/oauth/usage"]) {
        return nil;
    }
    return [NSURL URLWithString:[NSString stringWithFormat:@"https://%@%@", host, path]];
}

static NSArray *system_proxies(NSURL *url) {
    NSDictionary *settings = CFBridgingRelease(CFNetworkCopySystemProxySettings());
    if (!settings) return nil;
    return CFBridgingRelease(CFNetworkCopyProxiesForURL((__bridge CFURLRef)url, (__bridge CFDictionaryRef)settings));
}

static void pac_result(void *context, CFArrayRef list, CFErrorRef error) {
    NSMutableArray *proxies = (__bridge NSMutableArray *)context;
    if (!error && list) [proxies addObjectsFromArray:(__bridge NSArray *)list];
}

static void *pac_retain(void *context) { return (void *)CFRetain(context); }
static void pac_release(void *context) { CFRelease(context); }

// Only AutoDirect may load and evaluate a system PAC file. Use a private run
// loop mode to avoid pumping unrelated application events while waiting.
static NSArray *resolve_pac(NSDictionary *entry, NSURL *url, NSTimeInterval timeout) {
    NSMutableArray *result = [NSMutableArray array];
    CFStreamClientContext context = { .info = (__bridge void *)result, .retain = pac_retain, .release = pac_release };
    CFURLRef target = (__bridge CFURLRef)url;
    CFURLRef sourceURL = (__bridge CFURLRef)entry[(__bridge NSString *)kCFProxyAutoConfigurationURLKey];
    CFStringRef script = (__bridge CFStringRef)entry[(__bridge NSString *)kCFProxyAutoConfigurationJavaScriptKey];
    CFRunLoopSourceRef source = NULL;
    if (sourceURL) source = CFNetworkExecuteProxyAutoConfigurationURL(sourceURL, target, pac_result, &context);
    else if (script) source = CFNetworkExecuteProxyAutoConfigurationScript(script, target, pac_result, &context);
    if (source) {
        CFStringRef mode = CFSTR("HemoQuotaProxyResolution");
        CFRunLoopRef loop = CFRunLoopGetCurrent();
        CFRunLoopAddSource(loop, source, mode);
        CFRunLoopRunInMode(mode, timeout, true);
        CFRunLoopRemoveSource(loop, source, mode);
        CFRunLoopSourceInvalidate(source);
        CFRelease(source);
    }
    return result;
}

// Returns "http://host:port" for CONNECT tunnels or "socks5h://host:port"
// for SOCKS5 with remote DNS. Empty means DIRECT, nil means no permitted route.
static NSString *proxy_route(NSArray *entries, NSURL *url, BOOL strict, NSTimeInterval pacTimeout) {
    for (NSDictionary *entry in entries) {
        if (![entry isKindOfClass:NSDictionary.class]) continue;
        NSString *type = entry[(__bridge NSString *)kCFProxyTypeKey];
        if (![type isKindOfClass:NSString.class]) continue;
        if ([type isEqualToString:(__bridge NSString *)kCFProxyTypeNone]) {
            if (!strict) return @"";
            continue;
        }
        if ([type isEqualToString:(__bridge NSString *)kCFProxyTypeAutoConfigurationURL] ||
            [type isEqualToString:(__bridge NSString *)kCFProxyTypeAutoConfigurationJavaScript]) {
            if (strict || pacTimeout <= 0) continue;
            NSArray *resolved = resolve_pac(entry, url, pacTimeout);
            pacTimeout = 0;
            NSString *route = proxy_route(resolved, url, NO, 0);
            if (route) return route;
            continue;
        }
        BOOL socks = [type isEqualToString:(__bridge NSString *)kCFProxyTypeSOCKS];
        if (!socks && ![type isEqualToString:(__bridge NSString *)kCFProxyTypeHTTP] &&
            ![type isEqualToString:(__bridge NSString *)kCFProxyTypeHTTPS]) continue;
        NSString *rawHost = entry[(__bridge NSString *)kCFProxyHostNameKey];
        if (![rawHost isKindOfClass:NSString.class]) continue;
        NSString *host = rawHost.lowercaseString;
        NSNumber *port = entry[(__bridge NSString *)kCFProxyPortNumberKey];
        if (!host.length || ![port isKindOfClass:NSNumber.class] || port.integerValue < 1 ||
            port.integerValue > 65535 || port.doubleValue != port.integerValue) continue;
        if ([host isEqualToString:@"localhost"]) host = @"127.0.0.1"; // Never resolve localhost via DNS.
        if ([host containsString:@":"] && ![host hasPrefix:@"["]) host = [NSString stringWithFormat:@"[%@]", host];
        if (strict && !local_host(host)) continue;
        NSCharacterSet *allowed = [NSCharacterSet characterSetWithCharactersInString:@"0123456789abcdefghijklmnopqrstuvwxyz-.[]:"];
        if ([host rangeOfCharacterFromSet:allowed.invertedSet].location != NSNotFound) continue;
        return [NSString stringWithFormat:@"%@://%@:%ld", socks ? @"socks5h" : @"http", host, (long)port.integerValue];
    }
    return nil;
}

int32_t hq_probe_local_proxy(const uint8_t *url, size_t count, uint8_t *out, size_t capacity, uint64_t *length) {
    if (!length) return HQ_HTTP_ERR_BAD_ARG;
    *length = 0;
    if (!url || !count || !out || !capacity) return HQ_HTTP_ERR_BAD_ARG;
    @autoreleasepool {
        NSString *raw = ascii_text(url, count, 65536);
        if (!raw) return HQ_HTTP_ERR_BAD_URL;
        NSURL *target = [NSURL URLWithString:raw];
        if (![target.scheme.lowercaseString isEqualToString:@"https"] || !target.host.length) return HQ_HTTP_ERR_BAD_URL;
        NSString *route = proxy_route(system_proxies(target), target, YES, 0);
        return write_proxy([route componentsSeparatedByString:@"://"].lastObject, out, capacity, length);
    }
}

// Enforce loopback a second time at socket creation. No direct fallback or
// hostname resolution can route a strict request to a non-loopback peer.
static curl_socket_t local_socket(void *context, curlsocktype purpose, struct curl_sockaddr *address) {
    if (purpose != CURLSOCKTYPE_IPCXN || !context || !address) return CURL_SOCKET_BAD;
    uint16_t port = htons(*(const uint16_t *)context);
    if (address->family == AF_INET && address->addrlen >= sizeof(struct sockaddr_in)) {
        const struct sockaddr_in *a = (const struct sockaddr_in *)&address->addr;
        if (a->sin_port != port || a->sin_addr.s_addr != htonl(INADDR_LOOPBACK)) return CURL_SOCKET_BAD;
    } else if (address->family == AF_INET6 && address->addrlen >= sizeof(struct sockaddr_in6)) {
        const struct sockaddr_in6 *a = (const struct sockaddr_in6 *)&address->addr;
        if (a->sin6_port != port || !IN6_IS_ADDR_LOOPBACK(&a->sin6_addr)) return CURL_SOCKET_BAD;
    } else return CURL_SOCKET_BAD;
    return socket(address->family, address->socktype, address->protocol);
}

typedef struct {
    uint8_t *buffer;
    size_t length;
    size_t capacity;
    bool oversized;
} ResponseBuffer;

static size_t receive_body(char *ptr, size_t size, size_t count, void *userdata) {
    ResponseBuffer *b = userdata;
    if (!size || !count) return 0;
    if (count > (b->capacity - b->length) / size) {
        b->oversized = true;
        return 0;
    }
    size_t bytes = size * count;
    memcpy(b->buffer + b->length, ptr, bytes);
    b->length += bytes;
    return bytes;
}

static NSArray<NSString *> *provider_headers(const uint8_t *bytes, size_t count) {
    NSMutableArray *headers = [NSMutableArray arrayWithObjects:@"Cache-Control: no-cache", @"Pragma: no-cache", nil];
    if (!count) return headers;
    NSString *raw = ascii_text(bytes, count, 65536);
    if (!raw) return nil;
    NSMutableSet *seen = [NSMutableSet set];
    NSSet *allowed = [NSSet setWithArray:@[@"authorization", @"accept", @"user-agent", @"chatgpt-account-id",
                                           @"anthropic-beta", @"anthropic-version"]];
    for (NSString *line in [raw componentsSeparatedByString:@"\r\n"]) {
        if (!line.length) continue;
        NSRange colon = [line rangeOfString:@":"];
        if (colon.location == NSNotFound) return nil;
        NSString *name = [line substringToIndex:colon.location].lowercaseString;
        if (![allowed containsObject:name] || [seen containsObject:name]) return nil;
        NSString *value = [line substringFromIndex:NSMaxRange(colon)];
        if ([value hasPrefix:@" "]) value = [value substringFromIndex:1];
        if ([name isEqualToString:@"authorization"]) {
            if (![value hasPrefix:@"Bearer "]) return nil;
            value = [value substringFromIndex:7];
        }
        if (!visible_ascii(value)) return nil;
        [seen addObject:name];
        [headers addObject:line];
    }
    return headers;
}

static int32_t curl_error(CURLcode code) {
    switch (code) {
        case CURLE_OK: return HQ_HTTP_OK;
        case CURLE_OPERATION_TIMEDOUT: return HQ_HTTP_ERR_TIMEOUT;
        case CURLE_COULDNT_CONNECT: case CURLE_COULDNT_RESOLVE_HOST: case CURLE_COULDNT_RESOLVE_PROXY:
        case CURLE_SSL_CONNECT_ERROR: case CURLE_PEER_FAILED_VERIFICATION: return HQ_HTTP_ERR_CONNECT;
        case CURLE_SEND_ERROR: return HQ_HTTP_ERR_SEND;
        case CURLE_TOO_MANY_REDIRECTS: return HQ_HTTP_ERR_REDIRECT_BLOCKED;
        case CURLE_URL_MALFORMAT: return HQ_HTTP_ERR_BAD_URL;
        default: return HQ_HTTP_ERR_RESPONSE;
    }
}

static void initialize_curl(void *context) {
    *(CURLcode *)context = curl_global_init(CURL_GLOBAL_DEFAULT);
}

static int32_t transfer(NSURL *url, NSArray<NSString *> *headers, NSString *proxy, uint16_t localPort,
                        BOOL post, const uint8_t *body, size_t bodyLength, uint32_t timeout,
                        uint32_t *status, uint8_t *out, size_t capacity, uint64_t *length,
                        uint32_t *retry, uint32_t *error) {
    // Keep the self-signed-certificate exception tied to the local RPC even
    // if another POST caller is added in the future.
    if (post && (!localPort || proxy.length || ![url.host isEqualToString:@"127.0.0.1"] ||
                 url.port.unsignedIntValue != localPort)) return HQ_HTTP_ERR_BAD_URL;
    static dispatch_once_t once;
    static CURLcode initialization;
    dispatch_once_f(&once, &initialization, initialize_curl);
    if (initialization != CURLE_OK) return HQ_HTTP_ERR_OPEN;
    CURL *curl = curl_easy_init();
    if (!curl) return HQ_HTTP_ERR_OPEN;
    struct curl_slist *list = NULL;
    ResponseBuffer response = { .buffer = out, .capacity = capacity };
    int32_t result = HQ_HTTP_ERR_OPEN;
    CURLcode code = CURLE_OK;
    long httpStatus = 0;
    curl_off_t delay = 0;
    for (NSString *line in headers) {
        struct curl_slist *next = curl_slist_append(list, line.UTF8String);
        if (!next) goto done;
        list = next;
    }

    // Even on platforms with a different system libcurl version, never proceed
    // if an option (particularly a proxy or header constraint) was rejected.
#define SET(option, value) do { \
    code = curl_easy_setopt(curl, option, value); \
    if (code != CURLE_OK) { result = HQ_HTTP_ERR_REQUEST; goto done; } \
} while (0)
    SET(CURLOPT_URL, url.absoluteString.UTF8String);
    SET(CURLOPT_HTTPHEADER, list);
    SET(CURLOPT_HEADEROPT, (long)CURLHEADER_SEPARATE); // No origin auth on proxy CONNECT.
    SET(CURLOPT_NOSIGNAL, 1L);
    SET(CURLOPT_TIMEOUT_MS, (long)timeout);
    SET(CURLOPT_FOLLOWLOCATION, 0L);
    SET(CURLOPT_PROXY, proxy.UTF8String);
    SET(CURLOPT_NOPROXY, proxy.length ? "" : "*");
    SET(CURLOPT_ACCEPT_ENCODING, ""); // Cap decoded bytes in receive_body.
    SET(CURLOPT_WRITEFUNCTION, receive_body);
    SET(CURLOPT_WRITEDATA, &response);
    if (localPort) {
        SET(CURLOPT_OPENSOCKETFUNCTION, local_socket);
        SET(CURLOPT_OPENSOCKETDATA, &localPort);
    }
    if (post) {
        if ([url.scheme isEqualToString:@"https"]) {
            SET(CURLOPT_SSL_VERIFYPEER, 0L);
            SET(CURLOPT_SSL_VERIFYHOST, 0L);
        }
        SET(CURLOPT_POSTFIELDSIZE, (long)bodyLength);
        SET(CURLOPT_POSTFIELDS, bodyLength ? (const char *)body : "");
    } else {
        SET(CURLOPT_SSLVERSION, (long)CURL_SSLVERSION_TLSv1_2);
        SET(CURLOPT_SSL_VERIFYPEER, 1L);
        SET(CURLOPT_SSL_VERIFYHOST, 2L);
    }
#undef SET
    code = curl_easy_perform(curl);
    curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &httpStatus);
    if (httpStatus > 0) *status = (uint32_t)httpStatus;
    if (retry && curl_easy_getinfo(curl, CURLINFO_RETRY_AFTER, &delay) == CURLE_OK && delay > 0)
        *retry = (uint32_t)MIN(delay, 3600);
    if (httpStatus >= 300 && httpStatus < 400) result = HQ_HTTP_ERR_REDIRECT_BLOCKED;
    else if (response.oversized) result = HQ_HTTP_ERR_TOO_LARGE;
    else if (code != CURLE_OK) result = curl_error(code);
    else if (!httpStatus) result = HQ_HTTP_ERR_RESPONSE;
    else { *length = response.length; result = HQ_HTTP_OK; }

done:
    if (error) *error = (uint32_t)code; // Opaque numeric code only, never credentials or response text.
    curl_easy_cleanup(curl);
    curl_slist_free_all(list);
    return result;
}

int32_t hq_http_get(const uint8_t *url, size_t urlLength, const uint8_t *headerBytes, size_t headerLength,
                    uint32_t mode, uint32_t timeout, uint64_t maxBytes, uint32_t *status, uint8_t *out,
                    size_t capacity, uint64_t *length, uint32_t *retry, uint32_t *error) {
    if (status) *status = 0;
    if (length) *length = 0;
    if (retry) *retry = 0;
    if (error) *error = 0;
    if (!url || !urlLength || !status || !out || !length || mode > 1) return HQ_HTTP_ERR_BAD_ARG;
    @autoreleasepool {
        NSURL *target = provider_url(url, urlLength);
        if (!target) return HQ_HTTP_ERR_BAD_URL;
        NSArray *headers = provider_headers(headerBytes, headerLength);
        if (!headers) return HQ_HTTP_ERR_BAD_ARG;
        BOOL strict = mode == 0;
        if (!timeout) timeout = 8000;
        NSString *proxy = proxy_route(system_proxies(target), target, strict, MIN(2.0, timeout / 1000.0));
        if (!proxy.length && strict) return HQ_HTTP_ERR_PROXY_REQUIRED;
        uint16_t port = 0;
        if (strict) {
            port = (uint16_t)[NSURL URLWithString:proxy].port.unsignedIntValue;
            if (!port) return HQ_HTTP_ERR_PROXY_REQUIRED;
        }
        return transfer(target, headers, proxy ?: @"", port, NO, NULL, 0, timeout, status, out,
                        MIN(capacity, maxBytes ?: 131072), length, retry, error);
    }
}

int32_t hq_pid_is_alive(uint32_t pid) {
    return pid > 0 && pid <= INT32_MAX && kill((pid_t)pid, 0) == 0;
}

int32_t hq_http_post_local(uint32_t port, uint32_t https, const uint8_t *path, size_t pathLength,
                           const uint8_t *csrf, size_t csrfLength, const uint8_t *body, size_t bodyLength,
                           uint32_t timeout, uint64_t maxBytes, uint32_t *status, uint8_t *out, size_t capacity,
                           uint64_t *length, uint32_t *error) {
    if (status) *status = 0;
    if (length) *length = 0;
    if (error) *error = 0;
    if (!port || port > 65535 || !path || !pathLength || path[0] != '/' || !status || !out || !length ||
        bodyLength > 65536 || (!body && bodyLength)) return HQ_HTTP_ERR_BAD_ARG;
    @autoreleasepool {
        NSString *rpcPath = ascii_text(path, pathLength, 4096);
        NSCharacterSet *allowed = [NSCharacterSet characterSetWithCharactersInString:
            @"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._/"];
        if (!rpcPath || [rpcPath containsString:@"//"] || [rpcPath containsString:@".."] ||
            [rpcPath rangeOfCharacterFromSet:allowed.invertedSet].location != NSNotFound) return HQ_HTTP_ERR_BAD_URL;
        NSURL *target = [NSURL URLWithString:[NSString stringWithFormat:@"%@://127.0.0.1:%u%@",
                                              https ? @"https" : @"http", port, rpcPath]];
        if (!target) return HQ_HTTP_ERR_BAD_URL;
        NSMutableArray *headers = [NSMutableArray arrayWithObjects:@"Content-Type: application/json",
                                    @"Connect-Protocol-Version: 1", nil];
        if (csrfLength) {
            NSString *token = ascii_text(csrf, csrfLength, 65536);
            if (!visible_ascii(token)) return HQ_HTTP_ERR_BAD_ARG;
            [headers addObject:[@"X-Codeium-Csrf-Token: " stringByAppendingString:token]];
        }
        return transfer(target, headers, @"", (uint16_t)port, YES, body, bodyLength, timeout ?: 3000,
                        status, out, MIN(capacity, maxBytes ?: 524288), length, NULL, error);
    }
}

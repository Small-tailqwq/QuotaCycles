// Run from the repository root. This test embeds the shim for transport substitution.
// clang -fobjc-arc -std=c23 -Wall -Wextra -Werror macOS/tests/http_tests.m -framework Foundation -framework CFNetwork -lcurl -o /tmp/hq-http-tests
#import <Foundation/Foundation.h>
#import <CFNetwork/CFNetwork.h>
#include <arpa/inet.h>
#include <assert.h>
#include <curl/curl.h>
#include <signal.h>
#include <sys/socket.h>
#include <unistd.h>

static NSArray *proxies;
static NSString *lastURL, *lastProxy, *noProxy;
static NSMutableSet *sentHeaders;
static long verifyHost, verifyPeer, timeoutMS, follow, headerPolicy, postLength;
static int requests, resolutions;
static long responseStatus;
static curl_off_t retrySeconds;
static CURLcode responseCode;
static curl_write_callback writer;
static curl_opensocket_callback socketOpener;
static void *writerData, *socketData;
static uint16_t pinnedPort;
static const char *wireReply;
static int peerFD = -1, localFD = -1;

static CFDictionaryRef mock_settings(void) {
    ++resolutions;
    return CFBridgingRetain(@{});
}

static CFArrayRef mock_proxies(CFURLRef url, CFDictionaryRef settings) {
    assert(url && settings);
    return CFBridgingRetain(proxies);
}

// Pass all options to the real system libcurl for validation, but intercept
// the transfer itself. No network requests or real credentials are involved.
static void capture_option(CURLoption option, const void *value) {
    switch (option) {
        case CURLOPT_URL: lastURL = [NSString stringWithUTF8String:*(const char * const *)value]; break;
        case CURLOPT_PROXY: lastProxy = [NSString stringWithUTF8String:*(const char * const *)value]; break;
        case CURLOPT_NOPROXY: noProxy = [NSString stringWithUTF8String:*(const char * const *)value]; break;
        case CURLOPT_SSL_VERIFYHOST: verifyHost = *(const long *)value; break;
        case CURLOPT_SSL_VERIFYPEER: verifyPeer = *(const long *)value; break;
        case CURLOPT_FOLLOWLOCATION: follow = *(const long *)value; break;
        case CURLOPT_TIMEOUT_MS: timeoutMS = *(const long *)value; break;
        case CURLOPT_HEADEROPT: headerPolicy = *(const long *)value; break;
        case CURLOPT_POSTFIELDSIZE: postLength = *(const long *)value; break;
        case CURLOPT_WRITEFUNCTION: writer = *(const curl_write_callback *)value; break;
        case CURLOPT_WRITEDATA: writerData = *(void *const *)value; break;
        case CURLOPT_OPENSOCKETFUNCTION: socketOpener = *(const curl_opensocket_callback *)value; break;
        case CURLOPT_OPENSOCKETDATA: socketData = *(void *const *)value; break;
        case CURLOPT_HTTPHEADER:
            sentHeaders = [NSMutableSet set];
            for (struct curl_slist *it = *(struct curl_slist *const *)value; it; it = it->next)
                [sentHeaders addObject:[NSString stringWithUTF8String:it->data]];
            break;
        default: break;
    }
}

static int already_connected(void *context, curl_socket_t fd, curlsocktype purpose) {
    (void)context;
    assert(fd == localFD && purpose == CURLSOCKTYPE_IPCXN);
    return CURL_SOCKOPT_ALREADY_CONNECTED;
}

static CURLcode mock_perform(CURL *curl) {
    ++requests;
    assert(curl && writer && writerData);
    assert(follow == 0 && headerPolicy == CURLHEADER_SEPARATE);
    if (socketOpener) {
        assert(socketData != NULL);
        pinnedPort = *(uint16_t *)socketData;
    }
    if (wireReply) {
        // Two wire-format tests exercise libcurl's HTTP code with an in-process
        // AF_UNIX socket pair. Never resolve a real provider or open a TCP socket.
        assert(socketOpener && pinnedPort && peerFD == -1);
        assert(curl_easy_setopt(curl, CURLOPT_SOCKOPTFUNCTION, already_connected) == CURLE_OK);
        struct curl_slist *hosts = curl_slist_append(NULL, "chatgpt.com:443:127.0.0.1");
        assert(hosts && curl_easy_setopt(curl, CURLOPT_RESOLVE, hosts) == CURLE_OK);
        CURLcode result = curl_easy_perform(curl);
        curl_slist_free_all(hosts);
        return result;
    }
    if (responseCode != CURLE_OK) return responseCode;
    if (writer("{", 1, 1, writerData) != 1 || writer("}", 1, 1, writerData) != 1) return CURLE_WRITE_ERROR;
    return CURLE_OK;
}

static CURLcode mock_getinfo(CURL *curl, CURLINFO info, void *value) {
    assert(curl);
    if (wireReply) return curl_easy_getinfo(curl, info, value);
    if (info == CURLINFO_RESPONSE_CODE) *(long *)value = responseStatus;
    else if (info == CURLINFO_RETRY_AFTER) *(curl_off_t *)value = retrySeconds;
    else return CURLE_UNKNOWN_OPTION;
    return CURLE_OK;
}

static int mock_socket(int family, int type, int protocol) {
    assert((family == AF_INET || family == AF_INET6) && type == SOCK_STREAM);
    assert(protocol == 0 || protocol == IPPROTO_TCP);
    if (wireReply) {
        int fds[2];
        assert(peerFD == -1 && socketpair(AF_UNIX, SOCK_STREAM, 0, fds) == 0);
        localFD = fds[0];
        peerFD = fds[1];
        assert(write(peerFD, wireReply, strlen(wireReply)) == (ssize_t)strlen(wireReply));
        return localFD;
    }
    return 42;
}

#undef curl_easy_setopt
#undef curl_easy_getinfo
#define curl_easy_setopt(handle, option, value) ({ \
    __auto_type saved = (value); \
    capture_option((option), &saved); \
    curl_easy_setopt((handle), (option), saved); \
})
#define CFNetworkCopySystemProxySettings mock_settings
#define CFNetworkCopyProxiesForURL mock_proxies
#define socket mock_socket
#define curl_easy_perform mock_perform
#define curl_easy_getinfo mock_getinfo
#include "../../ffi/macos_http.m"

#define BYTES(s) ((const uint8_t *)(s)), strlen(s)
#define EQUAL(actual, expected) assert([(actual) isEqualToString:(expected)])
static const char *codex = "https://chatgpt.com/backend-api/wham/usage";
static const char *claude = "https://api.anthropic.com/api/oauth/usage";
static const char *rpc = "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary";
static const char *auth = "Authorization: Bearer synthetic\r\nAccept: application/json\r\nUser-Agent: codex-cli\r\nChatGPT-Account-Id: sample\r\n";
static uint8_t output[256];
static uint32_t status, retry, errorCode;
static uint64_t length;

static NSDictionary *proxy(CFStringRef type, NSString *host, NSNumber *port) {
    return @{(__bridge NSString *)kCFProxyTypeKey:(__bridge NSString *)type,
             (__bridge NSString *)kCFProxyHostNameKey:host, (__bridge NSString *)kCFProxyPortNumberKey:port};
}

static void reset(void) {
    responseStatus = 200;
    responseCode = CURLE_OK;
    retrySeconds = 0;
    status = retry = errorCode = UINT32_MAX;
    length = UINT64_MAX;
    lastURL = lastProxy = noProxy = nil;
    socketOpener = NULL;
    socketData = writerData = NULL;
    pinnedPort = 0;
    follow = verifyHost = verifyPeer = timeoutMS = headerPolicy = postLength = -1;
    memset(output, 0xAA, sizeof(output));
}

static void test_proxy_parser(void) {
    const char *valid[][2] = {
        {"127.0.0.1:1", "127.0.0.1:1"}, {"LOCALHOST:65535", "localhost:65535"},
        {"[::1]:8080", "[::1]:8080"}, {"http=127.0.0.1:1;https=localhost:2", "localhost:2"},
        {" PROXY 127.0.0.1:7890; DIRECT", "127.0.0.1:7890"}, {"http://127.0.0.1:10809/", "127.0.0.1:10809"},
        {"http=[::1]:1, 127.0.0.1:42", "127.0.0.1:42"}
    };
    for (size_t i = 0; i < sizeof(valid)/sizeof(*valid); i++) {
        assert(hq_parse_loopback_proxy(BYTES(valid[i][0]), output, sizeof(output), &length) == HQ_HTTP_OK);
        assert(length == strlen(valid[i][1]) && !memcmp(output, valid[i][1], length));
    }
    const char *invalid[] = {"DIRECT", "", "10.0.0.1:7890", "localhost.example:10808", "127.0.0.2:12",
        "127.0.0.1:0", "127.0.0.1:+123", "127.0.0.1:65536", "127.0.0.1", "::1:8080", "localhost:42#",
        "127.0.0.1:80@host", "user@localhost:80", "localhost:123/a", "socks=localhost:1"};
    for (size_t i = 0; i < sizeof(invalid)/sizeof(*invalid); i++) {
        assert(hq_parse_loopback_proxy(BYTES(invalid[i]), output, sizeof(output), &length) == HQ_HTTP_ERR_PROXY_REQUIRED);
        assert(!length);
    }
    assert(hq_parse_loopback_proxy((const uint8_t *)"localhost:1\0!", 13, output, sizeof(output), &length) == HQ_HTTP_ERR_PROXY_REQUIRED);
    assert(hq_parse_loopback_proxy(BYTES("localhost:1"), output, 2, &length) == HQ_HTTP_ERR_PROXY_REQUIRED);
    assert(hq_parse_loopback_proxy(NULL, 0, NULL, 0, NULL) == HQ_HTTP_ERR_BAD_ARG);
}

static int get(const char *url, const char *headers, uint32_t mode, uint64_t cap) {
    return hq_http_get(BYTES(url), BYTES(headers), mode, 0, cap, &status, output, sizeof(output), &length, &retry, &errorCode);
}

static void test_rejections(void) {
    reset();
    const char *invalid[] = {"http://chatgpt.com/backend-api/wham/usage", "https://chatgpt.com.evil.example/api/codex/usage",
        "https://evil.example/chatgpt.com", "https://user:pass@chatgpt.com/api/codex/usage",
        "https://chatgpt.com:8443/api/codex/usage", "https://chatgpt.com/../api/codex/usage",
        "https://chatgpt.com/api/codex/usage?x", "https://api.anthropic.com/api/codex/usage",
        "https://chatgpt.com/api/oauth/usage", "https://127.0.0.1/api/codex/usage", "file:///tmp",
        "https://chatgpt.com\\@evil.example/api/codex/usage", "https://chatgpt.com%00/api/codex/usage"};
    for (size_t i = 0; i < sizeof(invalid)/sizeof(*invalid); i++)
        assert(get(invalid[i], auth, 1, 0) == HQ_HTTP_ERR_BAD_URL);
    assert(get(codex, auth, 2, 0) == HQ_HTTP_ERR_BAD_ARG);
    assert(get(codex, "Authorization: Bearer x\r\nHost: example.com\r\n", 1, 0) == HQ_HTTP_ERR_BAD_ARG);
    assert(get(codex, "Authorization: Bearer x\nX-Test: no\r\n", 1, 0) == HQ_HTTP_ERR_BAD_ARG);
    assert(get(codex, "Accept: a\r\naccept: b\r\n", 1, 0) == HQ_HTTP_ERR_BAD_ARG);
    assert(get(codex, "Authorization: Basic no\r\n", 1, 0) == HQ_HTTP_ERR_BAD_ARG);
    assert(!requests && !resolutions && !status && !retry && !errorCode && !length);
}

static void test_routing(void) {
    reset();
    proxies = @[proxy(kCFProxyTypeNone, @"", @0), proxy(kCFProxyTypeHTTPS, @"proxy.example", @8080),
                proxy(kCFProxyTypeHTTPS, @"localhost", @65536), proxy(kCFProxyTypeAutoConfigurationURL, @"", @0)];
    assert(get(codex, auth, 0, 0) == HQ_HTTP_ERR_PROXY_REQUIRED);
    assert(hq_probe_local_proxy(BYTES(codex), output, sizeof(output), &length) == HQ_HTTP_ERR_PROXY_REQUIRED);
    assert(!length && !requests);
    proxies = @[proxy(kCFProxyTypeHTTPS, @"LOCALHOST", @7890)];
    assert(hq_probe_local_proxy(BYTES(codex), output, sizeof(output), &length) == HQ_HTTP_OK);
    assert(length == 14 && !memcmp(output, "127.0.0.1:7890", length));
    reset();
    assert(get(codex, auth, 0, 0) == HQ_HTTP_OK);
    assert(requests == 1 && length == 2 && !memcmp(output, "{}", 2) && status == 200);
    EQUAL(lastURL, @"https://chatgpt.com/backend-api/wham/usage");
    EQUAL(lastProxy, @"http://127.0.0.1:7890");
    EQUAL(noProxy, @"");
    assert(pinnedPort == 7890 && verifyHost == 2 && verifyPeer == 1 && timeoutMS == 8000);
    assert([sentHeaders containsObject:@"Authorization: Bearer synthetic"]);
    assert([sentHeaders containsObject:@"ChatGPT-Account-Id: sample"]);
    reset();
    proxies = @[proxy(kCFProxyTypeSOCKS, @"::1", @8000)];
    assert(get("https://CHAT.OPENAI.COM:443/api/codex/rate-limit-reset-credits", auth, 0, 0) == HQ_HTTP_OK);
    EQUAL(lastProxy, @"socks5h://[::1]:8000");
    EQUAL(lastURL, @"https://chat.openai.com/api/codex/rate-limit-reset-credits");
    assert(pinnedPort == 8000);
    reset();
    proxies = @[proxy(kCFProxyTypeHTTP, @"proxy.example", @80)];
    assert(get(claude, "anthropic-beta: oauth-2025-04-20\r\nanthropic-version: 2023-06-01\r\n", 1, 0) == HQ_HTTP_OK);
    assert([sentHeaders containsObject:@"anthropic-version: 2023-06-01"]);
    EQUAL(lastProxy, @"http://proxy.example:80");
    assert(!pinnedPort && verifyHost == 2 && verifyPeer == 1);
    reset();
    proxies = @[];
    assert(get(codex, auth, 1, 0) == HQ_HTTP_OK);
    EQUAL(lastProxy, @"");
    EQUAL(noProxy, @"*");
}

static void test_results(void) {
    reset();
    responseStatus = 429; retrySeconds = 7300;
    assert(get(codex, auth, 1, 0) == HQ_HTTP_OK && retry == 3600 && status == 429);
    reset();
    responseStatus = 307;
    assert(get(codex, auth, 1, 0) == HQ_HTTP_ERR_REDIRECT_BLOCKED && !length);
    reset();
    responseCode = CURLE_OPERATION_TIMEDOUT;
    assert(get(codex, auth, 1, 0) == HQ_HTTP_ERR_TIMEOUT && errorCode == CURLE_OPERATION_TIMEDOUT);
    reset();
    responseCode = CURLE_PEER_FAILED_VERIFICATION;
    assert(get(codex, auth, 1, 0) == HQ_HTTP_ERR_CONNECT);
    reset();
    assert(get(codex, auth, 1, 1) == HQ_HTTP_ERR_TOO_LARGE && !length && output[1] == 0xAA);
    ResponseBuffer buf = { .buffer = output, .capacity = 8 };
    assert(receive_body("x", SIZE_MAX, 2, &buf) == 0 && buf.oversized);
}

static int post(uint32_t port, uint32_t tls, const char *path, const char *csrf) {
    return hq_http_post_local(port, tls, BYTES(path), BYTES(csrf), BYTES("{}"), 0, 0, &status,
                              output, sizeof(output), &length, &errorCode);
}

static void test_loopback(void) {
    reset();
    int before = requests;
    int priorResolutions = resolutions;
    assert(!hq_pid_is_alive(0) && !hq_pid_is_alive(UINT32_MAX) && hq_pid_is_alive((uint32_t)getpid()));
    assert(post(0, 0, rpc, "abc") == HQ_HTTP_ERR_BAD_ARG);
    assert(post(65536, 0, rpc, "abc") == HQ_HTTP_ERR_BAD_ARG);
    assert(post(8080, 0, "//remote.example/", "abc") == HQ_HTTP_ERR_BAD_URL);
    assert(post(8080, 0, "/bad\r\n", "abc") == HQ_HTTP_ERR_BAD_URL);
    assert(post(8080, 0, rpc, "abc\r\nX-Test: no") == HQ_HTTP_ERR_BAD_ARG);
    assert(before == requests && !length);
    assert(post(8080, 1, rpc, "abc") == HQ_HTTP_OK);
    EQUAL(lastURL, @"https://127.0.0.1:8080/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary");
    EQUAL(lastProxy, @""); EQUAL(noProxy, @"*");
    assert(timeoutMS == 3000 && pinnedPort == 8080 && !verifyPeer && !verifyHost && postLength == 2);
    assert([sentHeaders containsObject:@"X-Codeium-Csrf-Token: abc"]);
    assert([sentHeaders containsObject:@"Connect-Protocol-Version: 1"]);
    assert(![sentHeaders containsObject:@"Authorization: Bearer synthetic"]);
    assert(priorResolutions == resolutions);
    reset();
    responseStatus = 302;
    assert(post(9000, 0, rpc, "abc") == HQ_HTTP_ERR_REDIRECT_BLOCKED && !length);
    uint16_t port = 8080;
    struct curl_sockaddr addr = { .family = AF_INET, .socktype = SOCK_STREAM, .addrlen = sizeof(struct sockaddr_in) };
    struct sockaddr_in *ipv4 = (struct sockaddr_in *)&addr.addr;
    ipv4->sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    ipv4->sin_port = htons(port);
    assert(local_socket(&port, CURLSOCKTYPE_IPCXN, &addr) == 42);
    ipv4->sin_port = htons(443);
    assert(local_socket(&port, CURLSOCKTYPE_IPCXN, &addr) == CURL_SOCKET_BAD);
    ipv4->sin_port = htons(port);
    ipv4->sin_addr.s_addr = htonl(INADDR_ANY);
    assert(local_socket(&port, CURLSOCKTYPE_IPCXN, &addr) == CURL_SOCKET_BAD);
}

static NSString *wire_request(void) {
    char buffer[4096];
    ssize_t size = recv(peerFD, buffer, sizeof(buffer), MSG_DONTWAIT);
    assert(size > 0 && size < (ssize_t)sizeof(buffer));
    close(peerFD);
    peerFD = localFD = -1;
    wireReply = NULL;
    return [[NSString alloc] initWithBytes:buffer length:(NSUInteger)size encoding:NSASCIIStringEncoding];
}

static void test_wire_format(void) {
    reset();
    wireReply = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}";
    assert(post(8080, 0, rpc, "test-csrf") == HQ_HTTP_OK);
    assert(length == 2 && !memcmp(output, "{}", 2) && status == 200);
    NSString *request = wire_request();
    assert([request hasPrefix:@"POST /exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary HTTP/1.1\r\n"]);
    assert([request containsString:@"Host: 127.0.0.1:8080\r\n"]);
    assert([request containsString:@"X-Codeium-Csrf-Token: test-csrf\r\n"]);
    assert([request hasSuffix:@"\r\n\r\n{}"]);

    reset();
    proxies = @[proxy(kCFProxyTypeHTTPS, @"127.0.0.1", @7890)];
    wireReply = "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    assert(get(codex, auth, 0, 0) != HQ_HTTP_OK);
    NSString *tunnel = wire_request();
    assert([tunnel hasPrefix:@"CONNECT chatgpt.com:443 HTTP/1.1\r\n"]);
    assert(![tunnel.lowercaseString containsString:@"authorization:"]);
    assert(![tunnel.lowercaseString containsString:@"chatgpt-account-id:"]);
    assert(![tunnel containsString:@"synthetic"]);
}

int main(void) {
    @autoreleasepool {
        test_proxy_parser();
        test_rejections();
        test_routing();
        test_results();
        test_loopback();
        test_wire_format();
        puts("HTTP shim tests passed (mocked transport, no network).");
    }
    return 0;
}

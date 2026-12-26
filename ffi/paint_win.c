// Small event-driven Win32 presenter for HemoQuota's Blood frames.
// Keep Blood's window/input host, DirectWrite shaper, glyph atlas and clipping ABI.
// One BGRA DIB per visible window. No animation loop, device, swap chain or upload rings.
#include "ui_win.h"
#include "ui_clips.h"
#include <windows.h>
#include <commctrl.h>
#include <wincodec.h>
#include <stdlib.h>

typedef blood_f32x4 Ink; // premultiplied linear RGBA
typedef blood_f32x2 Pt;
typedef struct {
    int l, t, r, b;
} Box;
struct UiGpu {
    HWND hwnd;
    HDC dc;
    HBITMAP bitmap;
    HGDIOBJ original;
    uint32_t *px;
    int w, h;
    float scale;
    bool panel;
    UiText *text;
    GlyphInst *glyphs;
    ClipRect *clips;
    uint32_t clip_count;
};

// HemoQuota uses one owning thread for both windows and for headless rendering.
static float linear[256];
static uint8_t srgb[32769];
static float falloff[1025];
static inline float unit(float v) { return !(v > 0) ? 0 : v < 1 ? v : 1; }
static inline float mix(float a, float b, float t) { return a + (b - a) * t; }
static inline uint32_t encode(float v) { return srgb[(int)(unit(v) * 32768 + 0.5f)]; }
static inline Ink unpack(blood_f16x4 v) { return __builtin_convertvector(v, Ink); }
static inline Pt pair(blood_f16x2 v) { return __builtin_convertvector(v, Pt); }

static void init_colors(void) {
    if (srgb[32768]) return;
    for (int i = 0; i < 256; ++i)
        linear[i] = ui_win_srgb_to_lin((uint8_t)i);
    for (int i = 0; i <= 1024; ++i)
        falloff[i] = .5f * erfcf((512 - i) * (.707107f / 128));
    for (int i = 0; i <= 32768; ++i) {
        float v = i / 32768.0f;
        float s = v < .0031308f ? v * 12.92f : 1.055f * powf(v, 1.0f / 2.4f) - .055f;
        srgb[i] = (uint8_t)(s * 255 + .5f);
    }
}

static inline uint32_t pack(Ink c) {
    return ((uint32_t)(unit(c.a) * 255 + .5f) << 24) | (encode(c.r) << 16) | (encode(c.g) << 8) | encode(c.b);
}

static inline void over(uint32_t *dst, Ink c) {
    if (c.a <= .0005f) return;
    if (c.a < 1) {
        uint32_t p = *dst;
        Ink old = {linear[(p >> 16) & 255], linear[(p >> 8) & 255], linear[p & 255], (p >> 24) / 255.0f};
        c += old * (1 - c.a);
    }
    *dst = pack(c);
}

// Convert clips once per primitive. Coordinates below are physical pixel centers.
static const ClipRect *clip_at(UiGpu *g, uint32_t i) { return i < g->clip_count ? &g->clips[i] : NULL; }

static Box bounds(UiGpu *g, float l, float t, float r, float b, const ClipRect *clip) {
    if (clip) {
        Ink q = clip->rect;
        if (q.x || q.y || q.z || q.w) {
            if (q.z <= 0 || q.w <= 0) return (Box){0};
            l = fmaxf(l, q.x * g->scale - .5f);
            t = fmaxf(t, q.y * g->scale - .5f);
            r = fminf(r, (q.x + q.z) * g->scale + .5f);
            b = fminf(b, (q.y + q.w) * g->scale + .5f);
        }
    }
    l = fmaxf(l, 0);
    t = fmaxf(t, 0);
    r = fminf(r, (float)g->w);
    b = fminf(b, (float)g->h);
    if (!(l < r && t < b)) return (Box){0};
    return (Box){(int)l, (int)t, (int)ceilf(r), (int)ceilf(b)};
}

static inline float clip_coverage(const ClipRect *clip, float k, float x, float y) {
    if (!clip) return 1;
    Ink q = clip->rect;
    if (!(q.x || q.y || q.z || q.w)) return 1;
    float l = x - q.x * k, r = q.z * k - l, t = y - q.y * k, b = q.w * k - t;
    if (l < 0 || r < 0 || t < 0 || b < 0) return 0;
    Ink radii = clip->radii * k;
    if (l < radii.x && t < radii.x) return unit(radii.x + .5f - hypotf(l - radii.x, t - radii.x));
    if (r < radii.y && t < radii.y) return unit(radii.y + .5f - hypotf(r - radii.y, t - radii.y));
    if (r < radii.z && b < radii.z) return unit(radii.z + .5f - hypotf(r - radii.z, b - radii.z));
    if (l < radii.w && b < radii.w) return unit(radii.w + .5f - hypotf(l - radii.w, b - radii.w));
    return 1;
}

static inline float edge(float dx, float dy, float radius, bool soft) {
    if (dx >= radius || dy >= radius) return fminf(dx, dy);
    float x = radius - dx, y = radius - dy;
    if (soft && radius > 1.5f && dx > -1 && dy > -1)
        return radius - powf(powf(x, 2.7f) + powf(y, 2.7f), 1.0f / 2.7f);
    return radius - sqrtf(x * x + y * y);
}

// The HUD's rim uses its accent color for both the top sheen and edge light.
static Ink glass_ink(Ink base, Ink rim, Ink border, Ink light, float cov, float ring, float d, float x, float y,
                     float w, float h, float radius) {
    float limit = fmaxf(1.25f * radius, 12);
    float kx = fminf(limit, fmaxf(w * .425f, 2)), ky = fminf(limit, fmaxf(h * .425f, 2));
    Pt n = {expf((x - w) / kx) - expf(-x / kx), expf((y - h) / ky) - expf(-y / ky)};
    n /= sqrtf(n.x * n.x + n.y * n.y + .015f);
    float top = unit(-n.y), bottom = unit(n.y), diagonal = .65f * n.x + .76f * n.y;
    float tl = powf(unit(-diagonal), 2.1f), br = powf(unit(diagonal), 2.4f);
    float strength = fmaxf(.001f, fmaxf(rim.r, fmaxf(rim.g, rim.b)));
    Ink accent = rim.a > .0005f ? rim / strength : (Ink){1, 1, 1, 0};
    float sheen = expf(-5.2f * unit(y / h)) * light.z * cov;
    Ink color = base * cov + accent * sheen;
    color.a = unit(base.a * cov + sheen * .4f);
    float amount = border.z * expf(-fmaxf(0, d) / (.36f * fmaxf(border.y, 1))) * cov *
                   (.72f + .28f * top + .14f * bottom + light.y * (.25f * tl + .18f * br));
    Ink glow = accent * amount;
    glow.a = fminf(.88f, amount * .82f);
    color = glow + color * (1 - glow.a);
    Ink edge = rim * (ring * (.45f + .55f * top + .25f * bottom + light.x * (.35f * tl + .22f * br)));
    return edge + color * (1 - unit(edge.a));
}

static float max_radius(Ink r) { return fmaxf(fmaxf(r.x, r.y), fmaxf(r.z, r.w)); }

// A shadow in a Blood card is followed by the opaque background in the same
// draw band. Skip only the fully covered interior, never the rounded edges.
static bool covered_by_fill(const QuadInst *q, const QuadInst *next) {
    if (!next || next->kind != 5 || ((q->flags ^ next->flags) & ~1u)) return false;
    return !memcmp(&q->rect, &next->rect, sizeof(q->rect)) && !memcmp(&q->clip, &next->clip, sizeof(q->clip)) &&
           !memcmp(&q->radii, &next->radii, sizeof(q->radii)) && unpack(next->fill).a >= 1 &&
           unpack(next->second_ink).a >= 1;
}

static void quad(UiGpu *g, const QuadInst *q, const QuadInst *next) {
    float k = g->scale;
    ClipRect local = {.rect = q->clip};
    const ClipRect *clip = &local;
    if (q->flags & UI_FLAG_CLIP_INDEX) {
        clip = clip_at(g, q->flags >> 16);
        if (!clip) return;
    }
    Ink rect = q->rect * k, radii = unpack(q->radii) * k;
    Ink fill = unpack(q->fill), second = unpack(q->second_ink), shadow = unpack(q->shadow);
    Ink border = unpack(q->border);
    float bw = border.x * k;
    bool gradient = q->kind == 5, glass = q->kind == 2 || q->kind == 3;
    float blur = q->kind == 0 && shadow.w > 0 ? shadow.x * k : 0;
    float dy = shadow.y * k;
    float pad = blur > 0 ? 2.4f * blur + fabsf(dy) + 2 : 1;
    float hw = rect.z * .5f, hh = rect.w * .5f, cx = rect.x + hw, cy = rect.y + hh;
    float cap = fminf(hw, hh);
    Box a = bounds(g, rect.x - pad, rect.y - pad, rect.x + rect.z + pad, rect.y + rect.w + pad, clip);
    if (!(cap > 0)) return;
    // The centers of the cards are long opaque runs. Convert a vertical
    // gradient once per row and leave the pixel loop to the antialiased edges.
    float radius_max = max_radius(radii);
    int inset = (int)ceilf(fmaxf(radius_max, bw) + pad + max_radius(clip->radii) * k + 2);
    int left = a.l + inset, right = a.r - inset;
    bool flat = q->kind == 0 || (gradient && shadow.x > .5f);
    bool hollow = q->kind == 0 && fill.a == 0 && (blur <= .01f || covered_by_fill(q, next));
    bool shadow_only = blur > .01f && fill.a == 0 && bw <= .01f;
    for (int y = a.t; y < a.b; ++y) {
        uint32_t *row = g->px + (size_t)y * g->w;
        float py = y + .5f, iy = hh - fabsf(py - cy);
        float v = unit((py - rect.y) / rect.w);
        Ink base = gradient && shadow.x > .5f ? fill + (second - fill) * v : fill;
        uint32_t solid = pack(base);
        for (int x = a.l; x < a.r; ++x) {
            if (x == left && left < right && iy > bw + .5f && flat && (hollow || base.a >= 1) &&
                clip_coverage(clip, k, x + .5f, py) == 1 && clip_coverage(clip, k, right - .5f, py) == 1) {
                if (!hollow) {
                    for (int i = left; i < right; ++i)
                        row[i] = solid;
                }
                x = right - 1;
                continue;
            }
            float px = x + .5f, ix = hw - fabsf(px - cx);
            float radius = fminf(cap, py < cy ? (px < cx ? radii.x : radii.y) : (px < cx ? radii.w : radii.z));
            if (hollow && ix > radius + bw + .5f && iy > bw + .5f) continue;
            float cc = clip_coverage(clip, k, px, py);
            if (!cc) continue;
            if (shadow_only) {
                float sd = edge(ix, hh - fabsf(py - cy - dy), radius, false);
                float alpha = shadow.w * cc * falloff[(int)(unit(.5f + sd / (8 * blur)) * 1024 + .5f)];
                over(row + x, (Ink){0, 0, 0, alpha});
                continue;
            }
            bool soft = (q->flags & 1) && radius < cap * .95f;
            float d = edge(ix, iy, radius, soft);
            float cov = radius_max <= .01f ? (float)(d >= 0) : unit(d + .5f);
            if (base.a >= 1 && cc == 1 && d > bw + .5f && flat) {
                row[x] = solid;
                continue;
            }
            Ink color = base * cov;
            if (gradient) {
                if (shadow.x <= .5f) color = (fill + (second - fill) * unit((px - rect.x) / rect.z)) * cov;
            } else if (glass) {
                if (!cov) continue;
                float ring = unit(cov - unit(d + .5f - fmaxf(bw, .5f * k)));
                color = glass_ink(base, second, border, shadow, cov, ring, d / k, (px - rect.x) / k,
                                  (py - rect.y) / k, rect.z / k, rect.w / k, radius / k);
            }
            if (!glass && bw > .01f) {
                float ring = cov - unit(d + .5f - bw);
                Ink rim = gradient ? (Ink){1, 1, 1, 1} * shadow.y : second;
                color = rim * ring + color * (1 - rim.a * ring / fmaxf(cov, .0001f));
            }
            if (blur > .01f && color.a < 1) {
                float sd = edge(ix, hh - fabsf(py - cy - dy), radius, false);
                color.a += (1 - color.a) * shadow.w * falloff[(int)(unit(.5f + sd / (8 * blur)) * 1024 + .5f)];
            }
            over(row + x, color * cc);
        }
    }
}

static inline float dot(Pt p, Pt q) { return p.x * q.x + p.y * q.y; }
static inline float cross(Pt p, Pt q) { return p.x * q.y - p.y * q.x; }
static inline float len(Pt p) { return sqrtf(dot(p, p)); }
static inline float low(float a, float b, float c) { return fminf(a, fminf(b, c)); }
static inline float high(float a, float b, float c) { return fmaxf(a, fmaxf(b, c)); }

static Box extent(UiGpu *g, Pt a, Pt b, Pt c, float margin, const ClipRect *clip) {
    return bounds(g, low(a.x, b.x, c.x) - margin, low(a.y, b.y, c.y) - margin, high(a.x, b.x, c.x) + margin,
                  high(a.y, b.y, c.y) + margin, clip);
}

static void triangle(UiGpu *g, const TriInst *tri) {
    const ClipRect *clip = clip_at(g, tri->meta.x);
    Pt a = tri->a * g->scale, b = tri->b * g->scale, c = tri->c * g->scale;
    Pt verts[] = {a, b, c}, sides[] = {b - a, c - b, a - c};
    float area = cross(b - a, c - a);
    if (fabsf(area) < .00001f) return;
    float sign = area > 0 ? 1 : -1;
    float inv[] = {sign / len(b - a), sign / len(c - b), sign / len(a - c)};
    Ink ca = unpack(tri->ink_a), cb = unpack(tri->ink_b), cc = unpack(tri->ink_c);
    Box box = extent(g, a, b, c, 1, clip);
    for (int y = box.t; y < box.b; ++y) {
        for (int x = box.l; x < box.r; ++x) {
            Pt p = {x + .5f, y + .5f};
            float cov = 1, w[3];
            for (int i = 0; i < 3; ++i) {
                float z = cross(sides[i], p - verts[i]);
                w[i] = unit(z / area);
                if (tri->meta.y & (8u << i)) {
                    Pt dir = sides[i] * sign;
                    if (z * sign < 0 || (!z && (dir.y > 0 || (!dir.y && dir.x <= 0)))) cov = 0;
                } else
                    cov = fminf(cov, .5f + z * inv[i]);
            }
            if (cov <= 0) continue;
            cov *= clip_coverage(clip, g->scale, p.x, p.y);
            over(&g->px[(size_t)y * g->w + x], (ca * w[1] + cb * w[2] + cc * w[0]) * (cov / (w[0] + w[1] + w[2])));
        }
    }
}

static inline Pt bezier(Pt a, Pt b, Pt c, float t) {
    return (a * (1 - t) + b * t) * (1 - t) + (b * (1 - t) + c * t) * t;
}

// Blood lowers the trend curves into short quadratics. Project onto the chord,
// then refine the nearest point for curved segments. Gauge rings use exact arcs.
static float nearest(Pt p, Pt a, Pt b, Pt c) {
    Pt chord = c - a, bend = a - 2 * b + c;
    float t = dot(p - a, chord) / fmaxf(dot(chord, chord), 1e-8f);
    if (dot(bend, bend) <= .0001f) return t;
    for (int i = 0; i < 3; ++i) {
        t = unit(t);
        Pt v = 2 * (b - a + bend * t), delta = bezier(a, b, c, t) - p;
        float denom = dot(v, v) + 2 * dot(delta, bend);
        if (denom < .0001f) break;
        t -= dot(delta, v) / denom;
    }
    return t;
}

static void stroke(UiGpu *g, const StrokeInst *s) {
    const ClipRect *clip = clip_at(g, s->meta.x);
    Ink ink = unpack(s->ink), range = unpack(s->arc);
    bool arc = s->meta.w == 2, round = (s->meta.z & 1) != 0;
    float k = g->scale, half = s->end_w.z * k, r = s->end_w.x * k;
    float lo = range.x, hi = range.y, a0 = s->ctrl.z, sweep = s->ctrl.w - a0;
    Pt a = s->ctrl.xy * k, b = s->ctrl.zw * k, c = s->end_w.xy * k;
    float start = a0 + sweep * lo, end = a0 + sweep * hi;
    Pt e0 = arc ? a + r * (Pt){cosf(start), sinf(start)} : bezier(a, b, c, lo);
    Pt e1 = arc ? a + r * (Pt){cosf(end), sinf(end)} : bezier(a, b, c, hi);
    Box box = arc ? extent(g, a - r, a, a + r, half + 1, clip) : extent(g, a, b, c, half + 1, clip);
    for (int y = box.t; y < box.b; ++y) {
        for (int x = box.l; x < box.r; ++x) {
            Pt p = {x + .5f, y + .5f};
            float t, d;
            if (arc) {
                Pt v = p - a;
                d = fabsf(len(v) - r);
                if (d > half + .375f) continue;
                float angle = fmodf(atan2f(v.y, v.x) - a0, 6.2831853f);
                if (sweep >= 0 && angle < 0) angle += 6.2831853f;
                if (sweep < 0 && angle > 0) angle -= 6.2831853f;
                t = sweep ? angle / sweep : 0;
            } else {
                t = nearest(p, a, b, c);
                d = len(p - bezier(a, b, c, unit(t)));
            }
            if (t < lo || t > hi) {
                if (!round) continue;
                float first = len(p - e0), last = len(p - e1);
                d = fminf(first, last);
                t = first < last ? lo : hi;
            }
            float cov = unit((half + .375f - d) / .75f);
            if (cov <= 0) continue;
            if ((s->meta.z & 16) && range.w > .01f && fmodf(t * s->end_w.w / range.w, 1) > s->meta.y / 255.0f)
                continue;
            if (range.z > .01f) {
                float fade = unit((t - lo) * s->end_w.w * k / range.z);
                cov *= fade * fade;
            }
            over(&g->px[(size_t)y * g->w + x], ink * (cov * clip_coverage(clip, k, p.x, p.y)));
        }
    }
}

// Match Blood's polarity-aware DirectWrite coverage without evaluating a power
// function for every text pixel. Adjacent glyphs generally share the same ink.
typedef struct {
    float lum, curve[256];
    uint32_t polarity;
} Coverage;
static void text_curve(Coverage *c, Ink ink, uint32_t polarity) {
    float lum = unit((ink.r * .2126f + ink.g * .7152f + ink.b * .0722f) / fmaxf(ink.a, .00001f));
    if (lum == c->lum && polarity == c->polarity) return;
    c->lum = lum;
    c->polarity = polarity;
    float color = (float)encode(lum);
    float dark = polarity == 1 ? 0 : polarity == 2 ? 1 : unit((color / 255.0f - .35f) / .3f);
    dark = dark * dark * (3 - 2 * dark);
    for (int i = 0; i < 256; ++i) {
        float a = i / 255.0f;
        float light_cov =
            fabsf(lum - linear[240]) < .02f
                ? a
                : unit((linear[(int)(mix(240, color, a) + .5f)] - linear[240]) / (lum - linear[240]));
        float dark_cov = fabsf(lum - linear[15]) < .02f
                             ? a
                             : unit((linear[(int)(mix(15, color, a) + .5f)] - linear[15]) / (lum - linear[15]));
        c->curve[i] = mix(light_cov, dark_cov, dark);
    }
}

static inline float texel(const uint8_t *src, int x, int y, int w, int h) {
    return (unsigned)x < (unsigned)w && (unsigned)y < (unsigned)h ? src[y * UI_ATLAS_DIM + x] : 0;
}

static void glyph(UiGpu *g, const GlyphInst *gl, Coverage *curve) {
    Ink ink = unpack(gl->color);
    Pt size = pair(gl->size), pos = gl->pos;
    Pt uv = pair(gl->uv_pos) * UI_ATLAS_DIM, uv_size = pair(gl->uv_size) * UI_ATLAS_DIM;
    if (!(uv_size.x >= 1 && uv_size.x <= UI_ATLAS_DIM && uv_size.y >= 1 && uv_size.y <= UI_ATLAS_DIM)) return;
    int w = (int)uv_size.x, h = (int)uv_size.y;
    if (!(size.x > 0 && size.y > 0) ||
        !(uv.x >= 0 && uv.y >= 0 && uv.x + w <= UI_ATLAS_DIM && uv.y + h <= UI_ATLAS_DIM))
        return;
    const uint8_t *src = ui_text_atlas(g->text) + (int)uv.y * UI_ATLAS_DIM + (int)uv.x;
    const ClipRect *clip = clip_at(g, gl->clip_ix & 65535u);
    uint32_t feather = (gl->clip_ix >> 16) & 16383u;
    Box box = bounds(g, pos.x, pos.y, pos.x + size.x, pos.y + size.y, clip);
    if (box.l == box.r) return;
    text_curve(curve, ink, gl->clip_ix >> 30);
    float kx = w / size.x, ky = h / size.y;
    for (int y = box.t; y < box.b; ++y) {
        float ty = (y + .5f - pos.y) * ky - .5f;
        int j = (int)floorf(ty);
        float fy = ty - j, fade = 1;
        if (feather && clip) {
            float offset = (y + .5f) / g->scale - clip->rect.y;
            fade = unit(fminf(offset, clip->rect.w - offset) * 64 / feather);
        }
        for (int x = box.l; x < box.r; ++x) {
            float tx = (x + .5f - pos.x) * kx - .5f;
            int i = (int)floorf(tx);
            float fx = tx - i;
            float v = texel(src, i, j, w, h);
            if (fx || fy) {
                float top = mix(v, texel(src, i + 1, j, w, h), fx);
                float bottom = mix(texel(src, i, j + 1, w, h), texel(src, i + 1, j + 1, w, h), fx);
                v = mix(top, bottom, fy);
            }
            if (v < .5f) continue;
            float cov = curve->curve[(int)(v + .5f)] * fade * clip_coverage(clip, g->scale, x + .5f, y + .5f);
            over(&g->px[(size_t)y * g->w + x], ink * cov);
        }
    }
}

static LRESULT CALLBACK paint_proc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp, UINT_PTR id, DWORD_PTR data) {
    UiGpu *g = (UiGpu *)data;
    if (msg == WM_NCDESTROY) {
        RemoveWindowSubclass(hwnd, paint_proc, id);
        g->hwnd = NULL;
    }
    if (msg == WM_ERASEBKGND) return 1;
    if (msg == WM_PRINTCLIENT) {
        BitBlt((HDC)wp, 0, 0, g->w, g->h, g->dc, 0, 0, SRCCOPY);
        return 0;
    }
    if (msg == WM_PAINT) {
        PAINTSTRUCT ps;
        HDC dc = BeginPaint(hwnd, &ps);
        if (dc && !g->panel) {
            RECT r = ps.rcPaint;
            BitBlt(dc, r.left, r.top, r.right - r.left, r.bottom - r.top, g->dc, r.left, r.top, SRCCOPY);
        }
        EndPaint(hwnd, &ps);
        return 0;
    }
    return DefSubclassProc(hwnd, msg, wp, lp);
}

static void present(UiGpu *g) {
    if (g->panel) {
        SIZE size = {g->w, g->h};
        POINT src = {0, 0};
        BLENDFUNCTION blend = {AC_SRC_OVER, 0, 255, AC_SRC_ALPHA};
        UpdateLayeredWindow(g->hwnd, NULL, NULL, &size, g->dc, &src, 0, &blend, ULW_ALPHA);
    } else {
        InvalidateRect(g->hwnd, NULL, FALSE);
        UpdateWindow(g->hwnd);
    }
}

bool ui_gpu_resize(UiGpu *g, uint32_t w, uint32_t h, float scale) {
    if (!g || !(scale > 0) || !w || !h || w * scale > 16384 || h * scale > 16384) return false;
    int pw = (int)lroundf(w * scale), ph = (int)lroundf(h * scale);
    if (!pw || !ph || (uint64_t)pw * ph > 64ull * 1024 * 1024) return false;
    if (pw != g->w || ph != g->h) {
        BITMAPINFO info = {.bmiHeader = {.biSize = sizeof(BITMAPINFOHEADER),
                                         .biWidth = pw,
                                         .biHeight = -ph,
                                         .biPlanes = 1,
                                         .biBitCount = 32,
                                         .biCompression = BI_RGB}};
        void *pixels = NULL;
        HBITMAP bm = CreateDIBSection(g->dc, &info, DIB_RGB_COLORS, &pixels, NULL, 0);
        if (!bm) return false;
        HGDIOBJ prev = SelectObject(g->dc, bm);
        if (!prev || prev == HGDI_ERROR) {
            DeleteObject(bm);
            return false;
        }
        if (g->bitmap)
            DeleteObject(g->bitmap);
        else
            g->original = prev;
        g->bitmap = bm;
        g->px = pixels;
        g->w = pw;
        g->h = ph;
    }
    if (g->scale != scale) ui_text_set_scale(g->text, scale);
    g->scale = scale;
    return true;
}

void ui_gpu_destroy(UiGpu *g) {
    if (!g) return;
    if (g->hwnd) RemoveWindowSubclass(g->hwnd, paint_proc, 1);
    if (g->original) SelectObject(g->dc, g->original);
    if (g->bitmap) DeleteObject(g->bitmap);
    if (g->dc) DeleteDC(g->dc);
    if (g->text) ui_text_destroy(g->text);
    free(g->clips);
    free(g->glyphs);
    free(g);
}

enum { GLYPHS = 32768, CLIPS = 16384 };
UiGpu *ui_gpu_create(const UiWinSurface *surf, uint32_t w, uint32_t h, float scale) {
    if (!surf || surf->kind == UI_WIN_SURFACE_DCOMP) return NULL;
    UiGpu *g = calloc(1, sizeof(*g));
    if (!g) return NULL;
    init_colors();
    g->hwnd = surf->hwnd;
    g->scale = scale;
    g->text = ui_text_create(scale);
    g->dc = CreateCompatibleDC(NULL);
    g->glyphs = malloc(GLYPHS * sizeof(GlyphInst));
    g->clips = malloc(CLIPS * sizeof(ClipRect));
    if (!g->dc || !g->text || !g->glyphs || !g->clips || !ui_gpu_resize(g, w, h, scale)) goto fail;
    if (g->hwnd) {
        g->panel = (GetWindowLongPtrW(g->hwnd, GWL_STYLE) & WS_POPUP) != 0;
        if (g->panel) {
            LONG_PTR ex = GetWindowLongPtrW(g->hwnd, GWL_EXSTYLE);
            SetWindowLongPtrW(g->hwnd, GWL_EXSTYLE, ex | WS_EX_LAYERED);
        }
        if (!SetWindowSubclass(g->hwnd, paint_proc, 1, (DWORD_PTR)g)) goto fail;
    }
    return g;
fail:
    ui_gpu_destroy(g);
    return NULL;
}

uint64_t ui_gpu_render(UiGpu *g, const QuadInst *quads, uint32_t qn, const TriInst *tris, uint32_t tn,
                       const TextRun *runs, uint32_t rn, const uint8_t *bytes, uint64_t byte_len,
                       const StrokeInst *strokes, uint32_t sn, const ImageInst *images, uint32_t in,
                       const ClipRect *clips, uint32_t cn, float sidebar, uint64_t flags) {
    (void)images;
    (void)in;
    (void)sidebar;
    if (!g || cn > CLIPS || (cn && !clips)) return 0;
    LARGE_INTEGER begin, end, freq;
    QueryPerformanceFrequency(&freq);
    QueryPerformanceCounter(&begin);
    GdiFlush();
    uint32_t bg = g->panel ? 0 : 0xff161618u;
    for (int i = 0; i < g->w * g->h; ++i)
        g->px[i] = bg;
    if (cn) memcpy(g->clips, clips, cn * sizeof(ClipRect));
    g->clip_count = cn;
    ui_text_begin_frame(g->text);
    Coverage curve = {.lum = -1};
    // Preserve Blood's draw order. Usually only one or two bands contain content.
    uint32_t bands[2][8] = {0};
    for (uint32_t i = 0; i < qn; ++i)
        ui_band_mask_set(bands[!!(quads[i].flags & UI_FLAG_OVERLAY)], ui_draw_band(quads[i].flags));
    for (uint32_t i = 0; i < tn; ++i)
        ui_band_mask_set(bands[!!(tris[i].meta.y & UI_FLAG_OVERLAY)], ui_tri_band(&tris[i]));
    for (uint32_t i = 0; i < sn; ++i)
        ui_band_mask_set(bands[!!(strokes[i].meta.z & UI_FLAG_OVERLAY)], ui_stroke_band(&strokes[i]));
    for (uint32_t i = 0; i < rn; ++i)
        ui_band_mask_set(bands[!!(runs[i].align & UI_RUN_OVERLAY)], ui_run_band(&runs[i]));
    for (int layer = 0; layer < 2; ++layer) {
        uint32_t *mask = bands[layer];
        for (uint32_t b = ui_band_mask_next(mask, 0); b <= UI_MAX_DRAW_BAND; b = ui_band_mask_next(mask, b + 1)) {
            for (uint32_t i = 0; i < qn; ++i)
                if (!!(quads[i].flags & UI_FLAG_OVERLAY) == layer && ui_draw_band(quads[i].flags) == b)
                    quad(g, quads + i, i + 1 < qn ? quads + i + 1 : NULL);
            for (uint32_t i = 0; i < tn; ++i)
                if (!!(tris[i].meta.y & UI_FLAG_OVERLAY) == layer && ui_tri_band(&tris[i]) == b)
                    triangle(g, tris + i);
            for (uint32_t i = 0; i < sn; ++i)
                if (!!(strokes[i].meta.z & UI_FLAG_OVERLAY) == layer && ui_stroke_band(&strokes[i]) == b)
                    stroke(g, strokes + i);
            uint32_t n = ui_text_shape_band(g->text, runs, rn, bytes, byte_len, layer != 0, b, g->glyphs, 0,
                                            GLYPHS, g->clips, &g->clip_count, CLIPS, cn);
            for (uint32_t i = 0; i < n; ++i)
                glyph(g, g->glyphs + i, &curve);
        }
    }
    if (g->hwnd && !(flags & UI_PRESENT_OFFSCREEN)) present(g);
    QueryPerformanceCounter(&end);
    return 1 + (end.QuadPart - begin.QuadPart) * 1000000 / freq.QuadPart;
}

UiText *ui_gpu_text(UiGpu *g) { return g ? g->text : NULL; }
bool ui_gpu_register_face(UiGpu *g, uint32_t face, const uint8_t *spec, uint64_t n, uint32_t weight) {
    return g && ui_text_register_face(g->text, face, spec, n, weight);
}
uint64_t ui_gpu_read_pixels(UiGpu *g, uint8_t *dst, uint64_t cap) {
    if (!g) return 0;
    if (!dst || !cap) return ((uint64_t)g->w << 32) | g->h;
    size_t n = (size_t)g->w * g->h * 4;
    if (cap < n) return 0;
    memcpy(dst, g->px, n);
    return n;
}

// Use the Windows PNG encoder for the existing headless CLI.
bool ui_gpu_save_png(UiGpu *g, const char *path) {
    if (!g || !path) return false;
    int count = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, NULL, 0);
    if (count <= 0) return false;
    wchar_t *name = calloc((size_t)count, sizeof(wchar_t));
    if (!name) return false;
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, name, count)) {
        free(name);
        return false;
    }
    HRESULT com = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED);
    IWICImagingFactory *factory = NULL;
    IWICStream *stream = NULL;
    IWICBitmapEncoder *encoder = NULL;
    IWICBitmapFrameEncode *frame = NULL;
    WICPixelFormatGUID fmt = GUID_WICPixelFormat32bppBGRA;
    bool ok =
        SUCCEEDED(CoCreateInstance(&CLSID_WICImagingFactory, NULL, CLSCTX_INPROC_SERVER, &IID_IWICImagingFactory,
                                   (void **)&factory)) &&
        SUCCEEDED(IWICImagingFactory_CreateStream(factory, &stream)) &&
        SUCCEEDED(IWICStream_InitializeFromFilename(stream, name, GENERIC_WRITE)) &&
        SUCCEEDED(IWICImagingFactory_CreateEncoder(factory, &GUID_ContainerFormatPng, NULL, &encoder)) &&
        SUCCEEDED(IWICBitmapEncoder_Initialize(encoder, (IStream *)stream, WICBitmapEncoderNoCache)) &&
        SUCCEEDED(IWICBitmapEncoder_CreateNewFrame(encoder, &frame, NULL)) &&
        SUCCEEDED(IWICBitmapFrameEncode_Initialize(frame, NULL)) &&
        SUCCEEDED(IWICBitmapFrameEncode_SetSize(frame, g->w, g->h)) &&
        SUCCEEDED(IWICBitmapFrameEncode_SetPixelFormat(frame, &fmt)) &&
        IsEqualGUID(&fmt, &GUID_WICPixelFormat32bppBGRA) &&
        SUCCEEDED(IWICBitmapFrameEncode_WritePixels(frame, g->h, g->w * 4, g->h * g->w * 4, (BYTE *)g->px)) &&
        SUCCEEDED(IWICBitmapFrameEncode_Commit(frame)) && SUCCEEDED(IWICBitmapEncoder_Commit(encoder));
    if (frame) IWICBitmapFrameEncode_Release(frame);
    if (encoder) IWICBitmapEncoder_Release(encoder);
    if (stream) IWICStream_Release(stream);
    if (factory) IWICImagingFactory_Release(factory);
    if (SUCCEEDED(com)) CoUninitialize();
    free(name);
    return ok;
}

// Synchronous DIB presentation has no GPU fences or external textures.
void *ui_gpu_swapchain(UiGpu *g) { return NULL; }
uint64_t ui_gpu_swapchain_gen(const UiGpu *g) { return 0; }
uint64_t ui_gpu_pending_fence(UiGpu *g, uint64_t token) { return 0; }
uint64_t ui_gpu_debug_error_count(const UiGpu *g) { return 0; }
void *ui_gpu_frame_latency_handle(const UiGpu *g) { return NULL; }
void ui_gpu_note_frame_latency_ready(UiGpu *g) {}
void ui_gpu_set_icon_run_prefix(UiGpu *g, uint32_t count) {}
uint32_t ui_gpu_upload_image(UiGpu *g, uint32_t i, const uint8_t *px, uint64_t n, uint32_t w, uint32_t h) {
    return 0;
}
void ui_gpu_release_image(UiGpu *g, uint32_t i) {}
bool ui_gpu_upload_external_pixels(UiGpu *g, uint32_t i, const uint8_t *px, uint64_t n, uint32_t w, uint32_t h,
                                   uint32_t stride, uint32_t order) {
    return false;
}
bool ui_gpu_clear_external_texture(UiGpu *g, uint32_t i) { return false; }

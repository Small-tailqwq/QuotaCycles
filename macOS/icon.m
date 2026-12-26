// Render the original drop and ECG geometry from scripts/embed-icon.ps1
// at each target resolution on an inset macOS icon tile.
#import <AppKit/AppKit.h>

static NSColor *color(unsigned rgb) {
    return [NSColor colorWithSRGBRed:(rgb >> 16) / 255.0 green:((rgb >> 8) & 255) / 255.0
                                blue:(rgb & 255) / 255.0 alpha:1];
}

static NSBezierPath *tile(void) {
    NSBezierPath *p = [NSBezierPath bezierPath];
    [p moveToPoint:NSMakePoint(512, 100)];
    [p lineToPoint:NSMakePoint(623, 100)];
    [p curveToPoint:NSMakePoint(924, 401) controlPoint1:NSMakePoint(845, 100) controlPoint2:NSMakePoint(924, 179)];
    [p lineToPoint:NSMakePoint(924, 623)];
    [p curveToPoint:NSMakePoint(623, 924) controlPoint1:NSMakePoint(924, 845) controlPoint2:NSMakePoint(845, 924)];
    [p lineToPoint:NSMakePoint(401, 924)];
    [p curveToPoint:NSMakePoint(100, 623) controlPoint1:NSMakePoint(179, 924) controlPoint2:NSMakePoint(100, 845)];
    [p lineToPoint:NSMakePoint(100, 401)];
    [p curveToPoint:NSMakePoint(401, 100) controlPoint1:NSMakePoint(100, 179) controlPoint2:NSMakePoint(179, 100)];
    [p closePath];
    return p;
}

static void render(int pixels) {
    CGContextRef c = NSGraphicsContext.currentContext.CGContext;
    CGContextScaleCTM(c, pixels/1024.0, pixels/1024.0);
    NSBezierPath *base = tile();
    [NSGraphicsContext saveGraphicsState];
    NSShadow *shadow = [NSShadow new];
    shadow.shadowBlurRadius = pixels * 0.023;
    shadow.shadowOffset = NSMakeSize(0, -pixels * 0.019);
    shadow.shadowColor = [NSColor colorWithWhite:0 alpha:0.35];
    [shadow set];
    [color(0x101219) setFill];
    [base fill];
    [NSGraphicsContext restoreGraphicsState];
    NSGradient *ink = [[NSGradient alloc] initWithStartingColor:color(0x12141a) endingColor:color(0x373946)];
    [ink drawInBezierPath:base angle:90];
    [color(0x464854) setStroke];
    base.lineWidth = 4.0;
    [base stroke];

    double unit = pixels <= 32 ? 6.7 : 6.0;
    CGContextTranslateCTM(c, 512 - unit * 50, 526 + unit * 50);
    CGContextScaleCTM(c, unit, -unit);
    NSBezierPath *drop = [NSBezierPath bezierPath];
    [drop moveToPoint:NSMakePoint(50,3)];
    [drop curveToPoint:NSMakePoint(11,62) controlPoint1:NSMakePoint(40,21) controlPoint2:NSMakePoint(11,44)];
    [drop curveToPoint:NSMakePoint(89,62) controlPoint1:NSMakePoint(11,110) controlPoint2:NSMakePoint(89,110)];
    [drop curveToPoint:NSMakePoint(50,3) controlPoint1:NSMakePoint(89,44) controlPoint2:NSMakePoint(60,21)];
    [drop closePath];
    [NSGraphicsContext saveGraphicsState];
    shadow.shadowColor = [NSColor colorWithSRGBRed:0.66 green:0 blue:0.15 alpha:0.45];
    shadow.shadowBlurRadius = pixels * 0.05;
    [shadow set];
    [color(0xb00936) setFill];
    [drop fill];
    [NSGraphicsContext restoreGraphicsState];
    NSGradient *red = [[NSGradient alloc] initWithColors:@[color(0xff6970),color(0xf62347),color(0xb00936)]];
    [red drawInBezierPath:drop angle:66];
    [NSGraphicsContext saveGraphicsState];
    [drop addClip];
    NSBezierPath *edge = [drop copy];
    edge.lineWidth = 2.0;
    [[NSColor colorWithWhite:1 alpha:0.17] setStroke];
    [edge stroke];
    [NSGraphicsContext restoreGraphicsState];
    NSBezierPath *pulse = [NSBezierPath bezierPath];
    [pulse moveToPoint:NSMakePoint(23,61)];
    [pulse lineToPoint:NSMakePoint(36,61)];
    [pulse lineToPoint:NSMakePoint(45,42)];
    [pulse lineToPoint:NSMakePoint(55,76)];
    [pulse lineToPoint:NSMakePoint(63,61)];
    [pulse lineToPoint:NSMakePoint(77,61)];
    [NSColor.whiteColor setStroke];
    pulse.lineWidth = pixels <= 32 ? 8.5 : 6.2;
    pulse.lineJoinStyle = NSLineJoinStyleRound;
    pulse.lineCapStyle = NSLineCapStyleRound;
    [pulse stroke];
}

int main(int argc, char **argv) {
    if (argc != 2) return 2;
    int sizes[] = {16,32,128,256,512};
    for (int i=0; i<5; i++) for (int scale=1; scale<=2; scale++) @autoreleasepool {
        int pixels = sizes[i] * scale;
        NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc]
            initWithBitmapDataPlanes:NULL pixelsWide:pixels pixelsHigh:pixels bitsPerSample:8 samplesPerPixel:4
            hasAlpha:YES isPlanar:NO colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:0 bitsPerPixel:0];
        NSGraphicsContext.currentContext = [NSGraphicsContext graphicsContextWithBitmapImageRep:bitmap];
        render(pixels);
        NSString *path = [NSString stringWithFormat:@"%s/icon_%dx%d%@.png", argv[1],sizes[i],sizes[i],scale==2 ? @"@2x" : @""];
        NSData *png = [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
        if (![png writeToFile:path atomically:YES]) return 1;
    }
}

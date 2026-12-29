// An accessory process with a private JSON-lines pipe to the DSH plugin.
// The mini panel subscribes to CoBot via the pipe only while it is open.
#import <Cocoa/Cocoa.h>
#import <ImageIO/ImageIO.h>

static const CGFloat PetSize = 112;

static void emit(NSDictionary *event) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:event options:NSJSONWritingWithoutEscapingSlashes error:nil];
    fwrite(data.bytes, 1, data.length, stdout);
    fputc('\n', stdout);
    fflush(stdout);
}

#import "CoBotChat.h"

static NSPanel *panel(NSView *view) {
    NSPanel *window = [[NSPanel alloc] initWithContentRect:view.frame
        styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel
        backing:NSBackingStoreBuffered defer:NO];
    window.contentView = view;
    window.opaque = NO;
    window.backgroundColor = NSColor.clearColor;
    window.hasShadow = NO;
    window.hidesOnDeactivate = NO;
    window.becomesKeyOnlyIfNeeded = YES;
    window.level = NSFloatingWindowLevel;
    window.animationBehavior = NSWindowAnimationBehaviorNone;
    window.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces |
        NSWindowCollectionBehaviorFullScreenAuxiliary | NSWindowCollectionBehaviorIgnoresCycle;
    return window;
}

// AppKit screen coordinates use the lower-left corner and can be negative.
static NSRect screenAt(NSPoint origin, CGFloat size) {
    NSPoint center = NSMakePoint(origin.x + size / 2, origin.y + size / 2);
    for (NSScreen *screen in NSScreen.screens)
        if (NSPointInRect(center, screen.frame)) return screen.visibleFrame;
    return NSScreen.mainScreen.visibleFrame;
}

static CGFloat bounded(double value, CGFloat minimum, CGFloat maximum) {
    return MAX(minimum, MIN(value, maximum));
}

static NSPoint fit(NSPoint p, NSSize size, NSRect area) {
    return NSMakePoint(round(MAX(NSMinX(area), MIN(p.x, NSMaxX(area) - size.width))),
                       round(MAX(NSMinY(area), MIN(p.y, NSMaxY(area) - size.height))));
}

@interface Pet : NSView <NSDraggingDestination>
- (void)receive:(NSDictionary *)message;
- (void)openTarget:(NSString *)target;
- (void)mini:(NSString *)tab;
- (void)dismiss;
- (void)snooze;
@end

// An accessory app's inactive window dims standard inline buttons. Use
// system colors with explicit contrast, retaining native button tracking.
@interface BubbleButton : NSButton
@end
@implementation BubbleButton
- (BOOL)acceptsFirstMouse:(NSEvent *)event { return YES; }
- (void)drawRect:(NSRect)rect {
    BOOL primary = self.tag == 1;
    NSColor *fill = primary ? NSColor.controlAccentColor : [NSColor.labelColor colorWithAlphaComponent:0.08];
    if (self.isHighlighted) fill = [fill blendedColorWithFraction:0.18 ofColor:NSColor.labelColor];
    [fill setFill];
    [[NSBezierPath bezierPathWithRoundedRect:self.bounds xRadius:8 yRadius:8] fill];
    NSDictionary *attrs = @{NSFontAttributeName:self.font, NSForegroundColorAttributeName:
        primary ? NSColor.alternateSelectedControlTextColor : NSColor.labelColor};
    NSSize size = [self.title sizeWithAttributes:attrs];
    [self.title drawAtPoint:NSMakePoint(round(NSMidX(self.bounds) - size.width/2),
        round(NSMidY(self.bounds) - size.height/2)) withAttributes:attrs];
}
@end

// Keep the unused space around the pet clickable. The host supplies at most
// a short plain-text preview, never the full message or its links.
@interface Bubble : NSView
@property(nonatomic, weak) Pet *pet;
@property(nonatomic, strong) NSTextField *label;
@property(nonatomic, strong) NSButton *closeButton;
@property(nonatomic, strong) NSArray<NSButton *> *actions;
@property(nonatomic) BOOL preview;
@property(nonatomic, strong) NSNumber *taskAlert;
@end

@implementation Bubble
- (NSButton *)button:(SEL)action {
    NSButton *button = [[BubbleButton alloc] initWithFrame:NSZeroRect];
    button.target = self;
    button.action = action;
    button.bordered = NO;
    button.tag = action == @selector(viewUpdate) ? 1 : 0;
    button.font = [NSFont systemFontOfSize:12 weight:NSFontWeightMedium];
    [self addSubview:button];
    return button;
}
- (instancetype)initWithFrame:(NSRect)rect {
    if (self = [super initWithFrame:rect]) {
        _label = [NSTextField wrappingLabelWithString:@""];
        _label.font = [NSFont systemFontOfSize:13 weight:NSFontWeightMedium];
        _label.maximumNumberOfLines = 3;
        [self addSubview:_label];
        _actions = @[[self button:@selector(viewUpdate)], [self button:@selector(reply)], [self button:@selector(later)]];
        _closeButton = [NSButton buttonWithTitle:@"" target:self action:@selector(dismiss)];
        [self addSubview:_closeButton];
        _closeButton.bordered = NO;
        _closeButton.image = [NSImage imageWithSystemSymbolName:@"xmark" accessibilityDescription:nil];
        _closeButton.contentTintColor = NSColor.secondaryLabelColor;
    }
    return self;
}
- (NSSize)configure:(NSString *)title preview:(BOOL)preview chinese:(BOOL)zh batch:(BOOL)batch {
    _preview = preview;
    CGFloat width = preview ? (zh ? 236 : 252) : (zh ? 258 : 280);
    _label.stringValue = title;
    CGFloat textWidth = width - (preview ? 26 : 46);
    CGFloat height = MIN(58, ceil([_label.cell cellSizeForBounds:NSMakeRect(0, 0, textWidth, 500)].height));
    CGFloat y = preview ? 11 : 42;
    _label.frame = NSMakeRect(13, y, textWidth, height);
    _label.alignment = preview ? NSTextAlignmentCenter : NSTextAlignmentLeft;
    _closeButton.hidden = preview;
    _closeButton.frame = NSMakeRect(width - 31, y + height - 20, 22, 22);
    _closeButton.toolTip = zh ? @"标为已读" : @"Mark as read";
    [_closeButton setAccessibilityLabel:_closeButton.toolTip];
    NSArray *titles = zh ? @[@"打开 CoBot", @"回复", @"10 分钟后提醒"] : @[@"Open CoBot", @"Reply", @"Snooze 10 min"];
    if (_taskAlert) titles = @[batch ? (zh ? @"查看最新" : @"View latest") : (zh ? @"查看任务" : @"View task")];
    CGFloat x = 11;
    for (NSUInteger i = 0; i < _actions.count; i++) {
        NSButton *button = _actions[i];
        button.hidden = preview || i >= titles.count;
        if (button.hidden) continue;
        button.title = titles[i];
        CGFloat w = i + 1 == titles.count ? width - x - 11 : i == 0 ? (zh ? 72 : 82) : (zh ? 50 : 54);
        button.frame = NSMakeRect(x, 9, w, 24);
        x += w + 5;
    }
    return NSMakeSize(width, y + height + 11);
}
- (BOOL)acceptsFirstMouse:(NSEvent *)event { return YES; }
- (NSView *)hitTest:(NSPoint)point {
    NSView *hit = [super hitTest:point];
    return hit == _label ? self : hit;
}
- (void)mouseUp:(NSEvent *)event {
    if (_taskAlert) [self viewUpdate];
    else [_pet mini:_preview ? @"tasks" : @"chat"];
}
- (void)viewUpdate { [_pet openTarget:_taskAlert ? @"task" : @"cobot"]; }
- (void)reply { [_pet mini:@"chat"]; }
- (void)later { [_pet snooze]; }
- (void)dismiss { [_pet dismiss]; }
- (void)drawRect:(NSRect)rect {
    NSBezierPath *body = [NSBezierPath bezierPathWithRoundedRect:NSInsetRect(self.bounds, 1, 1)
        xRadius:15 yRadius:15];
    [[NSColor.windowBackgroundColor colorWithAlphaComponent:0.98] setFill];
    [body fill];
    [NSColor.separatorColor setStroke];
    [body stroke];
}
@end

static void drawPetSymbol(NSString *name, NSPoint center, CGFloat side, NSColor *color) {
    NSImage *symbol = [NSImage imageWithSystemSymbolName:name accessibilityDescription:nil];
    if (!symbol) return;
    NSImageSymbolConfiguration *style = [NSImageSymbolConfiguration configurationWithPaletteColors:@[color]];
    symbol = [symbol imageWithSymbolConfiguration:style];
    CGFloat ratio = side / MAX(symbol.size.width, symbol.size.height);
    CGFloat w = symbol.size.width * ratio, h = symbol.size.height * ratio;
    [symbol drawInRect:NSMakeRect(center.x - w / 2, center.y - h / 2, w, h)];
}

static NSColor *captionColor(unsigned rgb, CGFloat alpha) {
    return [NSColor colorWithSRGBRed:(rgb >> 16) / 255.0 green:((rgb >> 8) & 255) / 255.0
        blue:(rgb & 255) / 255.0 alpha:alpha];
}

// Only local labels and system symbols are rendered, even if a tool name,
// a search term or a file path were to arrive on the status pipe.
@interface PetCaption : NSView
@property(nonatomic, copy) NSString *title, *symbol;
@end

@implementation PetCaption
- (NSFont *)font { return [NSFont systemFontOfSize:12 weight:NSFontWeightMedium]; }

- (void)configure:(NSString *)activity chinese:(BOOL)zh count:(NSInteger)count {
    NSDictionary *labels = @{
        @"thinking": @[@"正在思考", @"Thinking", @"sparkles"],
        @"working": @[@"正在执行任务", @"Working", @"gearshape"],
        @"check": @[@"正在检查任务", @"Checking tasks", @"checklist"],
        @"file": @[@"正在读取文件", @"Reading a file", @"doc.text"],
        @"search": @[@"正在搜索网页", @"Searching the web", @"magnifyingglass"],
        @"memory": @[@"正在查找记忆", @"Searching memory", @"book.closed"],
        @"connector": @[@"正在查询消息", @"Checking messages", @"text.bubble"],
        @"writing": @[@"正在回复你", @"Replying", @"square.and.pencil"],
        @"waiting": @[@"等你确认", @"Waiting for approval", @"clock"],
        @"success": @[@"任务已完成", @"Task complete", @"checkmark.circle"],
    };
    NSArray *entry = labels[activity];
    self.title = count > 1 && [activity isEqual:@"working"] ?
        [NSString stringWithFormat:(zh ? @"%ld 项任务进行中" : @"%ld active tasks"), (long)count] : entry[zh ? 0 : 1];
    self.symbol = entry[2];
    if (!_title) return;
    CGFloat width = ceil([_title sizeWithAttributes:@{NSFontAttributeName:self.font}].width) + 41;
    [self.window setContentSize:NSMakeSize(width, 26)];
    self.needsDisplay = YES;
}

- (void)drawRect:(NSRect)dirty {
    if (!_title) return;
    BOOL dark = [[self.effectiveAppearance bestMatchFromAppearancesWithNames:
        @[NSAppearanceNameDarkAqua, NSAppearanceNameAqua]] isEqual:NSAppearanceNameDarkAqua];
    BOOL waiting = [_symbol isEqual:@"clock"];
    NSColor *ink = captionColor(dark ? (waiting ? 0xFFEAC3 : 0xF5F9FF) : (waiting ? 0x754304 : 0x182F51), 1);
    NSColor *accent = captionColor(dark ? 0x93D3FF : 0x2460CD, 1);
    if (waiting) accent = captionColor(dark ? 0xFFCC71 : 0xC0720D, 1);
    if ([_symbol isEqual:@"checkmark.circle"]) accent = captionColor(dark ? 0x65EFBF : 0x078264, 1);
    NSBezierPath *pill = [NSBezierPath bezierPathWithRoundedRect:NSInsetRect(self.bounds, .5, .5)
        xRadius:13 yRadius:13];
    [captionColor(dark ? (waiting ? 0x292337 : 0x0F1A39) : (waiting ? 0xFFF7E8 : 0xFDFEFF), .93) setFill];
    [pill fill];
    [captionColor(waiting ? 0xFFC583 : 0xFFFFFF, dark ? .38 : .78) setStroke];
    [pill stroke];
    drawPetSymbol(_symbol, NSMakePoint(17, 13), 14, accent);
    NSDictionary *style = @{NSFontAttributeName:self.font, NSForegroundColorAttributeName:ink};
    CGFloat y = round((26 - [_title sizeWithAttributes:style].height) / 2);
    [_title drawAtPoint:NSMakePoint(29, y) withAttributes:style];
}
@end

@implementation Pet {
    NSPanel *_bubble, *_caption;
    CoBotChat *_chat;
    NSDictionary *_pack, *_options;
    NSTrackingArea *_tracking;
    NSString *_mood, *_action, *_asset, *_activity, *_overview;
    BOOL _completed;
    CGImageSourceRef _source;
    size_t _index, _frameIndex;
    NSImage *_image;
    NSPoint _anchor, _press, _start, _gaze;
    BOOL _pressed, _dragged, _moving, _sleeping, _zh;
    BOOL _held, _unread, _hovered, _drop, _hiddenForSpace, _focus, _hasPreview;
    NSInteger _activeCount;
    CFTimeInterval _started;
    NSString *_gesture;
}

- (NSRect)area { return screenAt(_anchor, NSWidth(self.bounds)); }

- (void)positionCaption {
    if (!_caption) return;
    if (_hiddenForSpace || _sleeping || ![(PetCaption *)_caption.contentView title]) {
        [_caption orderOut:nil];
        return;
    }
    NSRect area = self.area, pet = self.window.frame;
    NSSize size = _caption.frame.size;
    NSPoint p = NSMakePoint(NSMidX(pet) - size.width / 2, NSMinY(pet) - size.height - 2);
    if (p.y < NSMinY(area)) p.y = NSMaxY(pet) + 2;
    [_caption setFrameOrigin:fit(p, size, area)];
    if (!_caption.visible) [_caption orderFrontRegardless];
}

- (void)updateCaption {
    if (!_caption && !_completed && [_mood isEqual:@"idle"]) return;
    if (!_caption) {
        _caption = panel([[PetCaption alloc] initWithFrame:NSMakeRect(0, 0, 112, 26)]);
        _caption.ignoresMouseEvents = YES;
        _caption.hasShadow = YES;
    }
    [(PetCaption *)_caption.contentView configure:_completed ? @"success" : (_activity ?: _mood) chinese:_zh count:_activeCount];
    _caption.alphaValue = self.window.alphaValue;
    [self positionCaption];
    if (_bubble.visible) [self updateBubble];
}

- (void)endCompletion {
    _completed = NO;
    [self updateCaption];
}

- (void)updateBubble {
    NSRect area = self.area;
    NSSize size = _bubble.frame.size;
    CGFloat side = NSWidth(self.bounds);
    NSPoint p = NSMakePoint(_anchor.x + (side - size.width) / 2, _anchor.y + side);
    // When docked at the bottom, both panels sit above the character.
    if (_caption.visible && NSMinY(_caption.frame) >= p.y) p.y = NSMaxY(_caption.frame) + 4;
    if (p.y + size.height > NSMaxY(area))
        p.y = (_caption.visible ? NSMinY(_caption.frame) - 4 : _anchor.y) - size.height;
    [_bubble setFrameOrigin:fit(p, size, area)];
}

- (void)closeBubble {
    [self cancel:@selector(expireBubble)];
    [_bubble orderOut:nil];
    ((Bubble *)_bubble.contentView).label.stringValue = @"";
    ((Bubble *)_bubble.contentView).taskAlert = nil;
    _hasPreview = NO;
}

- (void)expireBubble {
    if (NSPointInRect(NSEvent.mouseLocation, _bubble.frame) && !_bubble.ignoresMouseEvents)
        [self performSelector:_cmd withObject:nil afterDelay:1.0];
    else [self closeBubble];
}

- (void)dismiss {
    [self closeBubble];
    _unread = NO;
    self.needsDisplay = YES;
    emit(@{@"type":@"dismiss"});
}

- (void)snooze {
    [self closeBubble];
    emit(@{@"type":@"snooze"});
}

- (void)showBubble:(NSString *)label status:(NSDictionary *)status {
    BOOL hover = !status;
    if (_hiddenForSpace || _chat.visible || (!hover && [_options[@"quiet"] boolValue])) return;
    // No inert controls when the user has asked to click through the pet.
    BOOL passive = self.window.ignoresMouseEvents;
    if (!_bubble) {
        Bubble *view = [[Bubble alloc] initWithFrame:NSMakeRect(0, 0, 160, 48)];
        view.pet = self;
        _bubble = panel(view);
        _bubble.hasShadow = YES;
    }
    Bubble *view = (Bubble *)_bubble.contentView;
    if (_bubble.visible && hover && !view.preview) return;
    view.taskAlert = status[@"taskAlert"];
    _hasPreview = view.taskAlert || [status[@"hasPreview"] boolValue];
    [self cancel:@selector(expireBubble)];
    _bubble.ignoresMouseEvents = passive;
    [_bubble setContentSize:[view configure:label preview:hover || passive chinese:_zh batch:[status[@"batch"] boolValue]]];
    [self updateBubble];
    view.needsDisplay = YES;
    [_bubble orderFrontRegardless];
    if (!hover) [self performSelector:@selector(expireBubble) withObject:nil afterDelay:8];
}

- (void)updateTrackingAreas {
    [super updateTrackingAreas];
    if (_tracking) [self removeTrackingArea:_tracking];
    _tracking = [[NSTrackingArea alloc] initWithRect:NSZeroRect options:NSTrackingMouseEnteredAndExited |
        NSTrackingActiveAlways | NSTrackingInVisibleRect owner:self userInfo:nil];
    [self addTrackingArea:_tracking];
}

- (void)hover {
    if (!_hovered || _pressed || _drop || self.window.ignoresMouseEvents) return;
    if (_overview.length) return [self showBubble:_overview status:nil];
    NSInteger hour = [NSCalendar.currentCalendar component:NSCalendarUnitHour fromDate:NSDate.date];
    NSString *text = [(PetCaption *)_caption.contentView title];
    if (!text) {
        if (_sleeping) text = _zh ? @"打个盹…" : @"Napping…";
        else if (hour < 6 || hour >= 22) text = _zh ? @"夜深了" : @"Good night";
        else if (hour < 12) text = _zh ? @"早上好" : @"Good morning";
        else if (hour < 18) text = _zh ? @"下午好" : @"Good afternoon";
        else text = _zh ? @"晚上好" : @"Good evening";
    }
    NSString *summary = _zh ? @"点击聊天" : @"Click to chat";
    if (_activeCount)
        summary = [NSString stringWithFormat:(_zh ? @"%ld 个进行中" : @"%ld active"), (long)_activeCount];
    [self showBubble:_caption.visible ? summary : [NSString stringWithFormat:@"%@ · %@", text, summary] status:nil];
}

- (void)endHover {
    if (((Bubble *)_bubble.contentView).preview) [self closeBubble];
}

- (void)mouseEntered:(NSEvent *)event {
    _hovered = YES;
    [self cancel:@selector(endHover)];
    [self cancel:@selector(hover)];
    [self performSelector:@selector(hover) withObject:nil afterDelay:0.52];
}

- (void)mouseExited:(NSEvent *)event {
    _hovered = NO;
    [self cancel:@selector(hover)];
    [self performSelector:@selector(endHover) withObject:nil afterDelay:0.25];
}

// Look only while idle. The vector is ephemeral, local to this window and
// never shared with the parent. Do no polling in still or reduced-motion mode.
- (void)look {
    [self cancel:@selector(look)];
    NSPoint gaze = NSZeroPoint;
    if (_moving && !_hiddenForSpace && [_options[@"follow"] boolValue] && !_sleeping &&
        !_dragged && !_action && [_mood isEqual:@"idle"]) {
        NSPoint point = NSEvent.mouseLocation;
        NSRect frame = self.window.frame;
        CGFloat x = point.x - NSMidX(frame), y = point.y - NSMidY(frame);
        CGFloat dist = MAX(NSWidth(frame) * 0.45, hypot(x, y));
        gaze = NSMakePoint(x / dist, y / dist);
        [self performSelector:_cmd withObject:nil afterDelay:0.125];
    }
    if (hypot(gaze.x - _gaze.x, gaze.y - _gaze.y) > 0.025) {
        _gaze = gaze;
        self.needsDisplay = YES;
    }
}

// Match the source artists' eye positions on their open, idle frames.
// Community characters get a small guiding sparkle without assuming anatomy.
- (void)drawGaze:(NSRect)art {
    if (NSEqualPoints(_gaze, NSZeroPoint) || _frameIndex == 1 || _asset != _pack[@"states"][@"idle"]) return;
    [NSGraphicsContext saveGraphicsState];
    NSAffineTransform *t = [NSAffineTransform transform];
    [t translateXBy:NSMinX(art) yBy:NSMaxY(art)];
    [t scaleXBy:NSWidth(art) / 256 yBy:-NSHeight(art) / 256];
    [t concat];
    if ([_pack[@"selected"] isEqual:@"inkdot"]) {
        for (int i = -1; i <= 1; i += 2) {
            [NSGraphicsContext saveGraphicsState];
            NSAffineTransform *eye = [NSAffineTransform transform];
            [eye translateXBy:128 + i * 42.68 yBy:151 - i * 5.24];
            [eye rotateByDegrees:11];
            [eye concat];
            [[NSColor colorWithSRGBRed:16/255. green:17/255. blue:26/255. alpha:1] setFill];
            [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(-24, -39, 48, 78)] fill];
            [NSColor.whiteColor setFill];
            [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(-22 + 10 * _gaze.x, -37 - 9 * _gaze.y, 44, 74)] fill];
            [NSGraphicsContext restoreGraphicsState];
        }
    } else if ([_pack[@"selected"] isEqual:@"whale-girl"]) {
        for (int i = -1; i <= 1; i += 2) {
            CGFloat x = 118 + 16*i + _gaze.x * 2.7, y = 105 - i - 2.6 * _gaze.y;
            [[NSColor colorWithSRGBRed:0.02 green:0.12 blue:0.32 alpha:0.92] setFill];
            [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(x - 3.4, y - 4.9, 6.8, 9.8)] fill];
            [NSColor.whiteColor setFill];
            [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(x - 1, y - 5.3, 4.4, 4.4)] fill];
        }
    } else if (_hovered) {
        [NSColor.controlAccentColor setFill];
        [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(122 + _gaze.x * 112, 122 - _gaze.y * 112, 12, 12)] fill];
    }
    [NSGraphicsContext restoreGraphicsState];
}

- (void)drawSymbol:(NSString *)name at:(NSPoint)center size:(CGFloat)side color:(NSColor *)color {
    drawPetSymbol(name, center, side, color);
}

- (void)drawRect:(NSRect)rect {
    CGFloat side = NSWidth(self.bounds);
    NSRect art = NSInsetRect(self.bounds, 4, 4);
    BOOL lifted = _dragged && _moving && ![_options[@"locked"] boolValue];
    if (lifted) art.origin.y += 3;
    if (_drop) {
        NSBezierPath *target = [NSBezierPath bezierPathWithRoundedRect:NSInsetRect(self.bounds, 1, 1) xRadius:18 yRadius:18];
        [[NSColor.controlAccentColor colorWithAlphaComponent:0.18] setFill];
        [target fill];
        [NSColor.controlAccentColor setStroke];
        target.lineWidth = 2;
        [target stroke];
    }
    [NSGraphicsContext saveGraphicsState];
    NSShadow *shadow = [[NSShadow alloc] init];
    shadow.shadowColor = [NSColor colorWithWhite:0 alpha:0.2];
    shadow.shadowBlurRadius = 4;
    shadow.shadowOffset = NSMakeSize(0, lifted ? -5 : -2);
    [shadow set];
    [_image drawInRect:art];
    [NSGraphicsContext restoreGraphicsState];
    [self drawGaze:art];
    if (lifted)
        [self drawSymbol:@"chevron.up.2" at:NSMakePoint(.16*side,.73*side) size:.16*side color:NSColor.controlAccentColor];
    if (_gesture) {
        CGFloat t = NSProcessInfo.processInfo.systemUptime - _started;
        if ([_gesture isEqual:@"heart"]) {
            for (int i = 0; i < 3; i++) {
                CGFloat f = bounded(t * 0.85 - i * .16, 0, 1);
                CGFloat x = .22 + .3 * i + .06 * sin(f * M_PI * 2);
                if (f > 0 && f < 1) [self drawSymbol:@"heart.fill" at:NSMakePoint(side*x, side*(.55+.37*f))
                    size:side*.17*sin(M_PI*f) color:NSColor.systemPinkColor];
            }
        } else if ([_gesture isEqual:@"ball"]) {
            CGFloat f = 4*t - floor(4*t), r = side*.072*bounded(MIN(t, 4 - t)*4, 0, 1);
            CGFloat x = side*(.5 - .37*cos(t*M_PI/2)), y = r + side*.28*4*f*(1-f);
            NSBezierPath *ball = [NSBezierPath bezierPathWithOvalInRect:NSMakeRect(x-r,y-r,2*r,2*r)];
            [NSColor.systemOrangeColor setFill];
            [ball fill];
            [NSColor.whiteColor setStroke];
            [ball stroke];
        } else if ([_gesture isEqual:@"book"] || [_gesture isEqual:@"snack"]) {
            BOOL reading = [_gesture isEqual:@"book"];
            [self drawSymbol:reading ? @"book.fill" : @"cup.and.saucer.fill"
                at:NSMakePoint(side * .45, side * (.31 + .02 * sin(5*t)))
                size:side*.31*bounded(MIN(t, 4 - t)*4, 0, 1)
                color:reading ? NSColor.systemTealColor : NSColor.systemOrangeColor];
        }
    }
    if (_drop) [self drawSymbol:@"plus.circle.fill" at:NSMakePoint(.82*side,.2*side) size:side*.22 color:NSColor.controlAccentColor];
    if (_unread) {
        CGFloat r = bounded(side * .046, 4.5, 8);
        NSRect dot = NSMakeRect(.88*side-r, .88*side-r, 2*r, 2*r);
        [NSColor.whiteColor setFill];
        [[NSBezierPath bezierPathWithOvalInRect:NSInsetRect(dot,-2,-2)] fill];
        [NSColor.systemRedColor setFill];
        [[NSBezierPath bezierPathWithOvalInRect:dot] fill];
    }
}

- (void)cancel:(SEL)selector {
    [NSObject cancelPreviousPerformRequestsWithTarget:self selector:selector object:nil];
}

// Keep only the current clip and decoded frame. Read WebP delays per frame
// so a blink with a long pause never needs a continuously running timer.
- (void)frameTick {
    size_t count = _source ? CGImageSourceGetCount(_source) : 0;
    CGImageRef image = count ? CGImageSourceCreateImageAtIndex(_source, _index, NULL) : NULL;
    if (!image) {
        if (_asset == _pack[@"idle"]) exit(2);
        [self play:_pack[@"idle"]];
        return;
    }
    _frameIndex = _index;
    _image = [[NSImage alloc] initWithCGImage:image size:self.bounds.size];
    CGImageRelease(image);
    self.needsDisplay = YES;
    if (count == 1 || !_moving) return;
    NSDictionary *properties = CFBridgingRelease(CGImageSourceCopyPropertiesAtIndex(_source, _index, NULL));
    NSDictionary *webp = properties[(__bridge NSString *)kCGImagePropertyWebPDictionary];
    NSTimeInterval delay = [webp[(__bridge NSString *)kCGImagePropertyWebPUnclampedDelayTime] doubleValue];
    _index = (_index + 1) % count;
    if (_index || !_action) [self performSelector:@selector(frameTick) withObject:nil afterDelay:MAX(0.04, delay)];
}

- (void)play:(NSString *)art {
    if (!art.length) exit(2);
    if (_asset == art && _image) return;
    [self cancel:@selector(frameTick)];
    _asset = art;
    _index = 0;
    if (_source) CFRelease(_source);
    NSString *base64 = [art componentsSeparatedByString:@","].lastObject;
    NSData *bytes = [[NSData alloc] initWithBase64EncodedString:base64 options:0];
    _source = bytes ? CGImageSourceCreateWithData((__bridge CFDataRef)bytes, NULL) : NULL;
    [self frameTick];
}

- (void)refresh {
    NSString *state = _sleeping ? @"sleeping" : _mood;
    NSString *asset = _action ? _pack[@"actions"][_action] : _pack[@"states"][state];
    [self play:(_moving && !_hiddenForSpace && asset) ? asset : _pack[@"idle"]];
    [self look];
}

- (void)finishAction {
    _action = nil;
    [self refresh];
}

- (void)react:(NSString *)action {
    if (!_moving || !_pack[@"actions"][action]) return;
    [self cancel:@selector(finishAction)];
    _action = action;
    _asset = nil;
    [self performSelector:@selector(finishAction) withObject:nil afterDelay:1.6];
}

- (void)endGesture {
    [self cancel:@selector(gestureTick)];
    if (!_gesture) return;
    _gesture = nil;
    [self.window setFrameOrigin:_anchor];
    if (_caption.visible) [self positionCaption];
    self.needsDisplay = YES;
}

// Position changes are temporary. Respect the anchor and stop when a
// window or pointer interaction would make motion distracting.
- (void)gestureTick {
    CGFloat t = NSProcessInfo.processInfo.systemUptime - _started;
    BOOL walk = [_gesture isEqual:@"walk"], land = [_gesture isEqual:@"land"];
    BOOL heart = [_gesture isEqual:@"heart"];
    if (!_moving || _hiddenForSpace || t >= (heart ? 1.55 : land ? .55 : 4) ||
        (!heart && !land && (_chat.visible || _hovered || _bubble.visible || _pressed || _drop))) {
        [self endGesture];
        return;
    }
    if (walk || land) {
        NSRect area = self.area;
        NSPoint p = _anchor;
        if (walk) {
            CGFloat direction = _anchor.x > NSMidX(area) ? -1 : 1;
            p.x += direction * NSWidth(self.bounds) * (1 - cos(M_PI * t/2)) / 2;
            p.y += 4 * fabs(sin(3 * M_PI * t));
            if (NSPointInRect(NSEvent.mouseLocation, NSInsetRect(NSMakeRect(p.x,p.y,
                NSWidth(self.bounds), NSHeight(self.bounds)), -8,-8))) {
                [self endGesture];
                return;
            }
        } else p.y += 17 * exp(-5*t) * fabs(sin(17*t));
        [self.window setFrameOrigin:fit(p, self.bounds.size, area)];
        if (_caption.visible) [self positionCaption];
    } else self.needsDisplay = YES;
    [self performSelector:_cmd withObject:nil afterDelay:1.0/24];
}

- (void)gesture:(NSString *)name {
    [self endGesture];
    if (!_moving || _hiddenForSpace) return;
    _gesture = name;
    _started = NSProcessInfo.processInfo.systemUptime;
    [self gestureTick];
}

- (void)wander {
    if (!_moving || _hiddenForSpace || _sleeping || ![_mood isEqual:@"idle"]) return;
    if (!_action && !_chat.visible && !_hovered && !_pressed && !_bubble.visible && !_drop) {
        NSString *gesture = @[@"walk", @"book", @"snack", @"ball"][arc4random_uniform(4)];
        [self gesture:gesture];
    }
    [self performSelector:_cmd withObject:nil afterDelay:65 + arc4random_uniform(70)];
}

- (void)sleep {
    [self cancel:@selector(wander)];
    [self endGesture];
    if (_chat.visible || _pressed || _dragged) {
        [self performSelector:_cmd withObject:nil afterDelay:60];
        return;
    }
    _sleeping = YES;
    [self positionCaption];
    [self refresh];
}

- (void)wake {
    [self cancel:@selector(wander)];
    [self cancel:@selector(sleep)];
    [self endGesture];
    _sleeping = NO;
    [self positionCaption];
    if (_moving && !_hiddenForSpace && [_mood isEqual:@"idle"]) {
        if ([_options[@"wander"] boolValue] && ![_options[@"locked"] boolValue])
            [self performSelector:@selector(wander) withObject:nil afterDelay:75];
        NSInteger hour = [NSCalendar.currentCalendar component:NSCalendarUnitHour fromDate:NSDate.date];
        [self performSelector:@selector(sleep) withObject:nil afterDelay:(hour < 6 || hour >= 22) ? 180 : 600];
    }
    [self refresh];
}

- (void)motionChanged:(NSNotification *)notification {
    _moving = [_pack[@"motion"] boolValue] && !NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion &&
        ([_pack[@"states"] count] || [_pack[@"actions"] count]);
    _action = nil;
    [self cancel:@selector(finishAction)];
    [self wake];
}

- (void)position:(NSPoint)point save:(BOOL)save {
    _anchor = fit(point, self.bounds.size, screenAt(point, NSWidth(self.bounds)));
    [self.window setFrameOrigin:_anchor];
    [self positionCaption];
    if (_bubble.visible) [self updateBubble];
    if (_chat.visible) [_chat moveTo:self.window.frame];
    if (save) emit(@{@"type":@"position", @"x":@(_anchor.x), @"y":@(_anchor.y)});
}

- (void)screensChanged:(NSNotification *)notification {
    [self endGesture];
    [self position:_anchor save:NO];
    [self updateVisibility];
}

- (void)spaceChanged:(NSNotification *)notification {
    if ([_options[@"hideFullscreen"] boolValue]) [self updateVisibility];
}

- (void)reset {
    [self cancel:@selector(endFocus)];
    _focus = NO;
    NSRect area = NSScreen.mainScreen.visibleFrame;
    [self position:NSMakePoint(NSMaxX(area) - NSWidth(self.bounds) - 36, NSMinY(area) + 36) save:_pack != nil];
    if (_pack) { [self updateVisibility]; [self wake]; }
}

- (void)updateVisibility {
    [self cancel:@selector(updateVisibility)];
    BOOL hide = _focus;
    if ([_options[@"hideFullscreen"] boolValue] && !hide) {
        // Only the system presentation flags. No screen recording, window
        // title sampling, meeting detection or global input hooks.
        NSApplicationPresentationOptions flags = NSApp.currentSystemPresentationOptions;
        hide = (flags & NSApplicationPresentationFullScreen) ||
            ((flags & NSApplicationPresentationHideMenuBar) && (flags & NSApplicationPresentationHideDock));
        [self performSelector:_cmd withObject:nil afterDelay:2];
    }
    if (_hiddenForSpace == hide) return;
    _hiddenForSpace = hide;
    if (hide) {
        [self cancel:@selector(toggleChat)];
        [self cancel:@selector(longPress)];
        _pressed = _dragged = _hovered = _drop = NO;
        // Temporarily hiding the pet must unsubscribe and clear history, but
        // a half-written message stays in memory for the next explicit open.
        [_chat suspend];
        [self closeBubble];
        [self.window orderOut:nil];
    } else [self.window orderFrontRegardless];
    [self wake];
}

- (void)focus {
    _focus = YES;
    [self updateVisibility];
    [self performSelector:@selector(endFocus) withObject:nil afterDelay:1800];
}

- (void)endFocus {
    _focus = NO;
    [self updateVisibility];
}

- (void)mini:(NSString *)tab {
    if (_hiddenForSpace) return;
    [self closeBubble];
    _unread = NO;
    self.needsDisplay = YES;
    [self wake];
    [_chat showAt:self.window.frame tab:tab];
}

- (void)toggleChat {
    if (_chat.visible) [_chat close];
    else [self mini:@"chat"];
}

// Expose one stable action to Voice Control and VoiceOver. macOS handles the
// voice command without a global event tap or an audio stream in the helper.
- (BOOL)isAccessibilityElement { return !_hiddenForSpace && !self.window.ignoresMouseEvents; }
- (NSString *)accessibilityRole { return NSAccessibilityButtonRole; }
- (NSString *)accessibilityLabel { return _zh ? @"唤醒小助手" : @"Wake CoBot"; }
- (NSString *)accessibilityValue { return _caption.visible ? [(PetCaption *)_caption.contentView title] : nil; }
- (BOOL)accessibilityPerformPress {
    if (!self.isAccessibilityElement || !self.window.visible) return NO;
    [self mini:@"chat"];
    return YES;
}

- (void)openTarget:(NSString *)target {
    NSNumber *alert = ((Bubble *)_bubble.contentView).taskAlert;
    [_chat close];
    [self closeBubble];
    if (alert && [target isEqual:@"task"]) emit(@{@"type":@"open", @"target":target, @"taskAlert":alert});
    else emit(@{@"type":@"open", @"target":target});
    // Target only the DSH instance that owns this helper, including when
    // the same application has several isolated desktop profiles open.
    pid_t pid = [_pack[@"hostPid"] intValue];
    NSRunningApplication *host = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
    if (![host.bundleIdentifier isEqual:@"com.deepseek.dsh"]) return;
    NSAppleEventDescriptor *reopen = [NSAppleEventDescriptor appleEventWithEventClass:kCoreEventClass
        eventID:kAEReopenApplication targetDescriptor:[NSAppleEventDescriptor descriptorWithProcessIdentifier:pid]
        returnID:kAutoGenerateReturnID transactionID:kAnyTransactionID];
    [reopen sendEventWithOptions:NSAppleEventSendNoReply | NSAppleEventSendNeverInteract timeout:1 error:nil];
    [host unhide];
    [host activateWithOptions:NSApplicationActivateAllWindows | NSApplicationActivateIgnoringOtherApps];
}

- (BOOL)acceptsFirstMouse:(NSEvent *)event { return YES; }

- (void)longPress {
    if (!_pressed || _dragged) return;
    _held = YES;
    [self react:@"petted"];
    [self wake];
    [self gesture:@"heart"];
}

- (void)mouseDown:(NSEvent *)event {
    if (event.modifierFlags & NSEventModifierFlagControl) return [self rightMouseDown:event];
    [self cancel:@selector(toggleChat)];
    [self cancel:@selector(hover)];
    [self endHover];
    _pressed = YES; _held = _dragged = NO;
    _press = NSEvent.mouseLocation;
    _start = self.window.frame.origin;
    [self endGesture];
    [self cancel:@selector(wander)];
    [self performSelector:@selector(longPress) withObject:nil afterDelay:0.52];
}

- (void)mouseDragged:(NSEvent *)event {
    if (!_pressed) return;
    NSPoint p = NSEvent.mouseLocation;
    CGFloat x = p.x - _press.x, y = p.y - _press.y;
    if (!_dragged && hypot(x, y) < 4) return;
    [self cancel:@selector(longPress)];
    if (!_dragged) {
        [self endGesture];
        self.needsDisplay = YES;
    }
    _dragged = YES;
    if ([_options[@"locked"] boolValue]) return;
    [self position:NSMakePoint(_start.x + x, _start.y + y) save:NO];
}

- (void)mouseUp:(NSEvent *)event {
    if (!_pressed) return;
    [self cancel:@selector(longPress)];
    _pressed = NO;
    if (_dragged) {
        _dragged = NO;
        [self wake];
        if (![_options[@"locked"] boolValue]) {
            NSPoint p = _anchor;
            NSRect area = self.area;
            // Magnetic edges without any monitoring of other applications.
            if (p.y - NSMinY(area) < 16) p.y = NSMinY(area);
            if (p.x - NSMinX(area) < 16) p.x = NSMinX(area);
            if (NSMaxX(area) - NSMaxX(self.window.frame) < 16) p.x = NSMaxX(area) - NSWidth(self.bounds);
            [self position:p save:YES];
            [self gesture:@"land"];
        }
        self.needsDisplay = YES;
    } else if (!_held) {
        [self closeBubble];
        [self react:event.clickCount > 2 ? @"greeting" : @"petted"];
        [self wake];
        if (event.clickCount >= 2) [self gesture:@"heart"];
        else [self performSelector:@selector(toggleChat) withObject:nil afterDelay:NSEvent.doubleClickInterval];
    }
}

- (void)hidePet {
    [self cancel:@selector(toggleChat)];
    [_chat close];
    [self closeBubble];
    [_caption orderOut:nil];
    emit(@{@"type":@"hide"});
}

- (NSDragOperation)draggingEntered:(id<NSDraggingInfo>)sender {
    if (![sender.draggingPasteboard canReadObjectForClasses:@[NSURL.class]
        options:@{NSPasteboardURLReadingFileURLsOnlyKey:@YES}]) return NSDragOperationNone;
    _drop = YES;
    [self endHover];
    [self wake];
    self.needsDisplay = YES;
    return NSDragOperationCopy;
}

- (void)draggingExited:(id<NSDraggingInfo>)sender {
    _drop = NO;
    self.needsDisplay = YES;
}

- (BOOL)performDragOperation:(id<NSDraggingInfo>)sender {
    [self draggingExited:sender];
    NSArray *paths = chatPaths(sender);
    if (!paths.count) return NO;
    [self mini:@"chat"];
    // The host must verify workspace authorization. Never read file contents
    // or automatically send a message on drop.
    [_chat drop:paths];
    return YES;
}

// Called only by the explicit "Sit on window" menu command. Read geometry
// once and keep no window identity, title or image. Never request access.
- (void)perch {
    NSRect area = self.area;
    CGFloat side = NSWidth(self.bounds);
    NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
    for (NSDictionary *window in windows) {
        if ([window[(id)kCGWindowLayer] intValue] != 0 ||
            [window[(id)kCGWindowOwnerPID] intValue] == NSProcessInfo.processInfo.processIdentifier) continue;
        CGRect rect;
        if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)window[(id)kCGWindowBounds], &rect)
            || rect.size.width < 2 * side || rect.size.height < side) continue;
        CGFloat y = NSMaxY(NSScreen.screens.firstObject.frame) - rect.origin.y;
        CGFloat left = MAX(NSMinX(rect), NSMinX(area));
        CGFloat right = MIN(NSMaxX(rect), NSMaxX(area));
        if (y < NSMinY(area) || y + side > NSMaxY(area) || right - left < side) continue;
        [self position:NSMakePoint(bounded(_anchor.x, left, right - side), y) save:NO];
        return;
    }
    [self dock];
}

- (void)dock {
    [self position:NSMakePoint(_anchor.x, NSMinY(self.area)) save:YES];
}

- (void)choose:(NSMenuItem *)item {
    NSDictionary *value = item.representedObject;
    if (value[@"tab"]) [self mini:value[@"tab"]];
    else if (value[@"target"]) [self openTarget:value[@"target"]];
    else emit(value);
}

- (NSMenuItem *)add:(NSString *)title menu:(NSMenu *)menu payload:(NSDictionary *)value {
    NSMenuItem *item = [menu addItemWithTitle:title action:@selector(choose:) keyEquivalent:@""];
    item.target = self;
    item.representedObject = value;
    return item;
}

- (NSMenu *)submenu:(NSString *)title in:(NSMenu *)menu {
    NSMenuItem *item = [menu addItemWithTitle:title action:NULL keyEquivalent:@""];
    item.submenu = [[NSMenu alloc] initWithTitle:title];
    item.submenu.appearance = menu.appearance;
    return item.submenu;
}

- (void)toggle:(NSString *)key title:(NSString *)title in:(NSMenu *)menu {
    BOOL on = [_options[key] boolValue];
    // In Objective-C, !on has type int. The host requires a JSON boolean.
    NSMenuItem *item = [self add:title menu:menu payload:@{@"type":@"options", @"options":@{key:on ? @NO : @YES}}];
    if (on) item.state = NSControlStateValueOn;
}

- (void)presets:(NSArray *)values key:(NSString *)key menu:(NSMenu *)menu {
    for (NSNumber *value in values) {
        NSString *title = [value.stringValue stringByAppendingString:[key isEqual:@"size"] ? @" px" : @"%"];
        NSMenuItem *item = [self add:title menu:menu payload:@{@"type":@"options", @"options":@{key:value}}];
        if ([value isEqual:_options[key]]) item.state = NSControlStateValueOn;
    }
}

- (NSMenu *)commands {
    NSMenu *menu = [[NSMenu alloc] init];
    menu.appearance = NSApp.appearance;
    [self add:_zh ? @"快速对话" : @"Quick chat" menu:menu payload:@{@"tab":@"chat"}];
    [self add:_zh ? @"任务进度" : @"Tasks" menu:menu payload:@{@"tab":@"tasks"}];
    [menu addItem:NSMenuItem.separatorItem];
    [self add:_zh ? @"打开 CoBot" : @"Open CoBot" menu:menu payload:@{@"target":@"cobot"}];
    [self add:_zh ? @"记忆库" : @"Memory library" menu:menu payload:@{@"target":@"library"}];
    [self add:_zh ? @"小助手设置" : @"Assistant settings" menu:menu payload:@{@"target":@"settings"}];
    [menu addItem:NSMenuItem.separatorItem];
    NSMenu *characters = [self submenu:_zh ? @"切换角色" : @"Character" in:menu];
    for (NSDictionary *row in _pack[@"characters"]) {
        NSMenuItem *item = [self add:row[@"name"] menu:characters payload:@{@"type":@"select", @"id":row[@"id"]}];
        if ([row[@"id"] isEqual:_pack[@"selected"]]) item.state = NSControlStateValueOn;
    }
    NSMenu *style = [self submenu:_zh ? @"外观与互动" : @"Appearance and motion" in:menu];
    [self presets:@[@80, @112, @144, @192] key:@"size" menu:[self submenu:_zh ? @"大小" : @"Size" in:style]];
    [self presets:@[@40, @60, @80, @100] key:@"opacity" menu:[self submenu:_zh ? @"不透明度" : @"Opacity" in:style]];
    [style addItem:NSMenuItem.separatorItem];
    [self toggle:@"motion" title:_zh ? @"桌宠动画" : @"Animate pet" in:style];
    [self toggle:@"follow" title:_zh ? @"视线跟随" : @"Follow pointer" in:style];
    [self toggle:@"wander" title:_zh ? @"空闲活动" : @"Idle activities" in:style];
    [style addItem:NSMenuItem.separatorItem];
    [self toggle:@"hideFullscreen" title:_zh ? @"全屏时隐藏" : @"Hide in full screen" in:style];
    [self toggle:@"quiet" title:_zh ? @"关闭气泡提醒" : @"Mute bubbles" in:style];
    [self toggle:@"clickThrough" title:_zh ? @"鼠标穿透（在设置中关闭）" : @"Click through (turn off in settings)" in:style];
    NSMenu *position = [self submenu:_zh ? @"位置" : @"Position" in:menu];
    [self toggle:@"locked" title:_zh ? @"固定位置" : @"Lock position" in:position];
    [position addItem:NSMenuItem.separatorItem];
    [position addItemWithTitle:_zh ? @"坐到窗口边沿" : @"Sit on window" action:@selector(perch) keyEquivalent:@""].target = self;
    [position addItemWithTitle:_zh ? @"坐在屏幕底部" : @"Sit at bottom" action:@selector(dock) keyEquivalent:@""].target = self;
    [position addItemWithTitle:_zh ? @"重置位置" : @"Reset position" action:@selector(reset) keyEquivalent:@""].target = self;
    [menu addItem:NSMenuItem.separatorItem];
    [menu addItemWithTitle:_zh ? @"隐藏 30 分钟" : @"Hide for 30 minutes" action:@selector(focus) keyEquivalent:@""].target = self;
    [menu addItemWithTitle:_zh ? @"关闭桌宠" : @"Turn off desktop pet" action:@selector(hidePet) keyEquivalent:@""].target = self;
    return menu;
}

- (void)rightMouseDown:(NSEvent *)event {
    [self cancel:@selector(toggleChat)];
    [self cancel:@selector(hover)];
    [self endHover];
    [self wake];
    [NSMenu popUpContextMenu:[self commands] withEvent:event forView:self];
}

- (void)receive:(NSDictionary *)message {
    NSString *type = message[@"type"];
    if ([type isEqual:@"quit"]) [NSApp terminate:nil];
    // Only this accessory process follows DSH. Older hosts omit the theme
    // and leave AppKit's default appearance in place.
    if ([type isEqual:@"theme"] || [type isEqual:@"setup"]) {
        NSString *theme = message[@"theme"];
        if ([theme isEqual:@"dark"]) NSApp.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
        else if ([theme isEqual:@"light"]) NSApp.appearance = [NSAppearance appearanceNamed:NSAppearanceNameAqua];
        _caption.contentView.needsDisplay = YES;
    }
    if ([type isEqual:@"setup"]) {
        BOOL first = !_pack;
        _options = message[@"options"];
        CGFloat side = bounded([(_options[@"size"] ?: @(PetSize)) doubleValue], 80, 192);
        [self.window setContentSize:NSMakeSize(side, side)];
        self.window.alphaValue = bounded([(_options[@"opacity"] ?: @100) doubleValue], 40, 100) / 100;
        self.window.ignoresMouseEvents = [_options[@"clickThrough"] boolValue];
        [self closeBubble];
        if (first) {
            _mood = @"idle";
            _chat = [CoBotChat new];
            __weak Pet *weakSelf = self;
            _chat.openCoBot = ^{ [weakSelf openTarget:@"cobot"]; };
            [self registerForDraggedTypes:@[NSPasteboardTypeFileURL]];
            [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(screensChanged:)
                name:NSApplicationDidChangeScreenParametersNotification object:nil];
            [NSWorkspace.sharedWorkspace.notificationCenter addObserver:self selector:@selector(motionChanged:)
                name:NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification object:nil];
            [NSWorkspace.sharedWorkspace.notificationCenter addObserver:self selector:@selector(spaceChanged:)
                name:NSWorkspaceActiveSpaceDidChangeNotification object:nil];
            if (message[@"x"] && message[@"y"])
                [self position:NSMakePoint([message[@"x"] doubleValue], [message[@"y"] doubleValue]) save:NO];
            else [self reset];
        } else [self position:_anchor save:NO];
        _pack = message;
        _zh = [_pack[@"lang"] isEqual:@"zh"];
        [self updateCaption];
        [_chat configure:message];
        [self updateVisibility];
        [self motionChanged:nil];
        if (first) {
            if (!_hiddenForSpace) [self.window orderFrontRegardless];
            emit(@{@"type":@"ready"});
        }
    } else if (_pack && [type isEqual:@"reset"]) {
        [self reset];
    } else if ([type isEqual:@"view"] || [type isEqual:@"result"]) {
        [_chat receive:message];
    } else if (_pack && [type isEqual:@"status"]) {
        BOOL changed = message[@"mood"] && ![_mood isEqual:message[@"mood"]];
        if (changed) _mood = message[@"mood"];
        NSString *activity = message[@"activity"] ?: message[@"mood"];
        if (activity) _activity = [activity isEqual:@"speaking"] ? @"writing" : activity;
        // Completion is independent of the animation and of the unread
        // bubble. A new operation or a pending decision takes precedence.
        if (message[@"action"] || (activity && ![activity isEqual:@"idle"])) {
            [self cancel:@selector(endCompletion)];
            _completed = [message[@"action"] isEqual:@"success"] && ![_mood isEqual:@"waiting"];
            if (_completed) [self performSelector:@selector(endCompletion) withObject:nil afterDelay:3];
        }
        if (message[@"activeCount"]) _activeCount = [message[@"activeCount"] integerValue];
        if (activity || message[@"action"] || message[@"activeCount"]) [self updateCaption];
        if (message[@"overview"]) _overview = message[@"overview"];
        if (_hasPreview && [message[@"clearBubble"] boolValue]) [self closeBubble];
        if (message[@"unread"]) {
            _unread = [message[@"unread"] boolValue];
            if (!_unread && (!((Bubble *)_bubble.contentView).preview || _bubble.ignoresMouseEvents))
                [self closeBubble];
            self.needsDisplay = YES;
        }
        if (message[@"action"]) [self react:message[@"action"]];
        if ([message[@"bubble"] length] && (!message[@"unread"] || _unread))
            [self showBubble:message[@"bubble"] status:message];
        else if (_hovered && ((Bubble *)_bubble.contentView).preview) [self hover];
        if (changed || message[@"bubble"] || message[@"action"]) [self wake];
    }
}
@end

int main(void) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        Pet *pet = [[Pet alloc] initWithFrame:NSMakeRect(0, 0, PetSize, PetSize)];
        NSPanel *window = panel(pet);
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            char *line = NULL;
            size_t capacity = 0;
            ssize_t length;
            while ((length = getline(&line, &capacity, stdin)) > 0) {
                @autoreleasepool {
                    if (length > 3 * 1024 * 1024) break;
                    NSData *bytes = [NSData dataWithBytes:line length:length];
                    NSDictionary *message = [NSJSONSerialization JSONObjectWithData:bytes options:0 error:nil];
                    if (![message isKindOfClass:NSDictionary.class]) break;
                    dispatch_async(dispatch_get_main_queue(), ^{ [pet receive:message]; });
                }
            }
            free(line);
            // Also exit on pipe loss if AppKit is running a modal menu.
            exit(0);
        });
        [NSApp run];
        [window orderOut:nil];
    }
    return 0;
}

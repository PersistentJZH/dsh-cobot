// Local AppKit client of CoBot's permission-filtered view. No conversation
// database, file access or remote content loading in this helper.
#import <Cocoa/Cocoa.h>
#import <ImageIO/ImageIO.h>

@interface CoBotChat : NSObject <NSTextViewDelegate, NSSpeechSynthesizerDelegate>
@property(nonatomic, copy) void (^openCoBot)(void);
@property(nonatomic, readonly) BOOL visible;
- (void)configure:(NSDictionary *)setup;
- (void)showAt:(NSRect)petFrame tab:(NSString *)tab;
- (void)moveTo:(NSRect)petFrame;
- (void)drop:(NSArray<NSString *> *)paths;
- (BOOL)pasteImages:(NSPasteboard *)pasteboard;
- (void)receive:(NSDictionary *)message;
- (void)suspend;
- (void)close;
@end

@interface CoBotPanel : NSPanel
@property(nonatomic, weak) CoBotChat *chat;
@end
@implementation CoBotPanel
- (BOOL)canBecomeKeyWindow { return YES; }
- (BOOL)canBecomeMainWindow { return NO; }
- (void)cancelOperation:(id)sender { [self.chat close]; }
- (BOOL)performKeyEquivalent:(NSEvent *)event {
    // The accessory process has no application menu.
    if ((event.modifierFlags & NSEventModifierFlagDeviceIndependentFlagsMask) == NSEventModifierFlagCommand) {
        NSString *key = event.charactersIgnoringModifiers.lowercaseString;
        if ([key isEqual:@"w"]) { [self.chat close]; return YES; }
        NSString *action = @{@"a":@"selectAll:", @"c":@"copy:", @"v":@"paste:", @"x":@"cut:"}[key];
        if (action && [self.firstResponder isKindOfClass:NSTextView.class])
            return [NSApp sendAction:NSSelectorFromString(action) to:self.firstResponder from:self];
    }
    return [super performKeyEquivalent:event];
}
@end

@interface CoBotFlippedView : NSView
@end
@implementation CoBotFlippedView
- (BOOL)isFlipped { return YES; }
@end

static NSArray<NSString *> *chatPaths(id<NSDraggingInfo> info) {
    NSArray<NSURL *> *urls = [info.draggingPasteboard readObjectsForClasses:@[NSURL.class]
        options:@{ NSPasteboardURLReadingFileURLsOnlyKey:@YES }];
    NSMutableArray *paths = [NSMutableArray array];
    for (NSURL *url in urls) if (url.fileURL && url.path.length) [paths addObject:url.path];
    return paths;
}

// Accept only file references on the native drop target. Even NSTextView
// must route them through CoBot instead of inserting local paths or contents.
@interface CoBotEditor : NSTextView
@property(nonatomic, weak) CoBotChat *chat;
@end
@implementation CoBotEditor
- (void)paste:(id)sender {
    if (self.editable && ![self.chat pasteImages:NSPasteboard.generalPasteboard]) [super paste:sender];
}
- (NSDragOperation)draggingEntered:(id<NSDraggingInfo>)info {
    return chatPaths(info).count ? NSDragOperationCopy : NSDragOperationNone;
}
- (NSDragOperation)draggingUpdated:(id<NSDraggingInfo>)info { return NSDragOperationCopy; }
- (BOOL)prepareForDragOperation:(id<NSDraggingInfo>)info { return YES; }
- (BOOL)performDragOperation:(id<NSDraggingInfo>)info {
    [self.chat drop:chatPaths(info)];
    return YES;
}
@end

@interface CoBotPaper : NSView
@property(nonatomic, weak) CoBotChat *chat;
@property(nonatomic) CGFloat composerHeight;
@end
@implementation CoBotPaper
- (void)drawRect:(NSRect)dirtyRect {
    NSBezierPath *paper = [NSBezierPath bezierPathWithRoundedRect:NSInsetRect(self.bounds, .5, .5)
        xRadius:17 yRadius:17];
    [NSColor.windowBackgroundColor setFill];
    [paper fill];
    [NSColor.separatorColor setStroke];
    [paper stroke];
    if (self.composerHeight) {
        NSBezierPath *box = [NSBezierPath bezierPathWithRoundedRect:NSMakeRect(12, 12, self.bounds.size.width - 24, self.composerHeight)
            xRadius:12 yRadius:12];
        [NSColor.textBackgroundColor setFill];
        [box fill];
        [box stroke];
    }
}
- (void)mouseDown:(NSEvent *)event {
    if (event.locationInWindow.y > self.bounds.size.height - 48) [self.window performWindowDragWithEvent:event];
}
- (NSDragOperation)draggingEntered:(id<NSDraggingInfo>)info {
    return chatPaths(info).count ? NSDragOperationCopy : NSDragOperationNone;
}
- (BOOL)performDragOperation:(id<NSDraggingInfo>)info {
    [self.chat drop:chatPaths(info)];
    return YES;
}
@end

// Only accept bitmap data copied explicitly, never resolve a file URL or
// fetch an image from HTML. macOS often supplies a screenshot as TIFF.
static NSDictionary *chatImage(CGImageSourceRef source, NSData *bytes, NSUInteger remaining, BOOL *limit) {
    NSString *type = (__bridge NSString *)CGImageSourceGetType(source);
    NSDictionary *types = @{@"public.png":@"png", @"public.jpeg":@"jpeg", @"org.webmproject.webp":@"webp",
                            @"com.compuserve.gif":@"gif", @"public.tiff":@"png"};
    NSString *format = type ? types[type] : nil;
    if (!format || !CGImageSourceGetCount(source)) return nil;
    NSDictionary *info = CFBridgingRelease(CGImageSourceCopyPropertiesAtIndex(source, 0, NULL));
    NSUInteger w = [info[(__bridge NSString *)kCGImagePropertyPixelWidth] unsignedIntegerValue];
    NSUInteger h = [info[(__bridge NSString *)kCGImagePropertyPixelHeight] unsignedIntegerValue];
    if (!w || !h) return nil;
    if (w > 64000000 / h) { *limit = YES; return nil; }
    if ([type isEqual:NSPasteboardTypeTIFF]) {
        CGImageRef bitmap = CGImageSourceCreateImageAtIndex(source, 0, NULL);
        if (!bitmap) return nil;
        NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:bitmap];
        CGImageRelease(bitmap);
        bytes = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
    }
    if (!bytes.length) return nil;
    if (bytes.length > remaining) { *limit = YES; return nil; }
    NSDictionary *options = @{(__bridge NSString *)kCGImageSourceCreateThumbnailFromImageAlways:@YES,
        (__bridge NSString *)kCGImageSourceCreateThumbnailWithTransform:@YES,
        (__bridge NSString *)kCGImageSourceThumbnailMaxPixelSize:@144};
    CGImageRef thumb = CGImageSourceCreateThumbnailAtIndex(source, 0, (__bridge CFDictionaryRef)options);
    if (!thumb) return nil;
    NSImage *preview = [[NSImage alloc] initWithCGImage:thumb size:NSZeroSize];
    CGImageRelease(thumb);
    return @{@"preview":preview, @"bytes":@(bytes.length),
        @"url":[NSString stringWithFormat:@"data:image/%@;base64,%@", format, [bytes base64EncodedStringWithOptions:0]]};
}

static NSTextField *chatLabel(NSString *title, CGFloat size, NSFontWeight weight, NSColor *color, NSRect frame) {
    NSTextField *label = [NSTextField labelWithString:title];
    label.frame = frame;
    label.font = [NSFont systemFontOfSize:size weight:weight];
    label.textColor = color;
    label.lineBreakMode = NSLineBreakByTruncatingTail;
    return label;
}

static NSButton *chatButton(NSString *title, NSString *symbol, id target, SEL action, NSRect frame) {
    NSButton *button = [NSButton buttonWithTitle:title target:target action:action];
    if (symbol) {
        button.image = [NSImage imageWithSystemSymbolName:symbol accessibilityDescription:title];
        button.imagePosition = NSImageOnly;
        button.bordered = NO;
        button.showsBorderOnlyWhileMouseInside = YES;
        button.bezelStyle = NSBezelStyleRegularSquare;
        button.toolTip = title;
    } else {
        button.controlSize = NSControlSizeSmall;
        button.bezelStyle = NSBezelStyleRounded;
    }
    button.accessibilityLabel = title;
    button.frame = frame;
    return button;
}

static NSScrollView *chatScroll(NSRect frame) {
    NSScrollView *scroll = [[NSScrollView alloc] initWithFrame:frame];
    scroll.drawsBackground = NO;
    scroll.hasVerticalScroller = YES;
    scroll.autohidesScrollers = YES;
    scroll.scrollerStyle = NSScrollerStyleOverlay;
    return scroll;
}

static void chatText(NSTextView *text, NSScrollView *scroll) {
    text.minSize = NSMakeSize(0, scroll.contentSize.height);
    text.maxSize = NSMakeSize(CGFLOAT_MAX, CGFLOAT_MAX);
    text.verticallyResizable = YES;
    text.horizontallyResizable = NO;
    text.autoresizingMask = NSViewWidthSizable;
    text.textContainer.containerSize = NSMakeSize(scroll.contentSize.width, CGFLOAT_MAX);
    text.textContainer.widthTracksTextView = YES;
    text.textContainer.lineFragmentPadding = 0;
    text.drawsBackground = NO;
    text.richText = NO;
    text.importsGraphics = NO;
    text.automaticLinkDetectionEnabled = NO;
    text.automaticDataDetectionEnabled = NO;
    text.automaticTextReplacementEnabled = NO;
    text.automaticQuoteSubstitutionEnabled = NO;
    text.automaticDashSubstitutionEnabled = NO;
    text.automaticSpellingCorrectionEnabled = NO;
    text.continuousSpellCheckingEnabled = NO;
    text.allowsUndo = NO;
    text.font = [NSFont systemFontOfSize:14];
    text.textColor = NSColor.labelColor;
    scroll.documentView = text;
}

static NSURL *chatWebURL(id link) {
    NSURL *url = [link isKindOfClass:NSURL.class] ? link :
        [link isKindOfClass:NSString.class] ? [NSURL URLWithString:link] : nil;
    NSString *scheme = url.scheme.lowercaseString;
    if (!([scheme isEqual:@"https"] || [scheme isEqual:@"http"]) || !url.host.length ||
        url.baseURL || url.user || url.password) return nil;
    NSString *decoded = url.absoluteString.stringByRemovingPercentEncoding;
    if (!decoded || [decoded containsString:@"[REDACTED]"] || [decoded hasSuffix:@"…"] ||
        [decoded containsString:@"\\"] ||
        [decoded rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location != NSNotFound) return nil;
    return url;
}

static NSAttributedString *chatMarkdown(NSString *source) {
    NSAttributedString *parsed = [[NSAttributedString alloc] initWithMarkdownString:source
        options:nil baseURL:nil error:nil];
    // An entity can decode to a control character that was filtered on the pipe.
    if (!parsed.length || [parsed.string rangeOfString:@"[\\x00-\\x08\\x0b-\\x1f\\x7f\\u202a-\\u202e\\u2066-\\u2069]"
        options:NSRegularExpressionSearch].location != NSNotFound)
        return [[NSAttributedString alloc] initWithString:source];
    return parsed;
}

// Build a fresh string using local styles. Preserve only explicit web links in
// completed replies, never attachments, images or arbitrary Markdown attributes.
static void chatReply(NSMutableAttributedString *text, NSString *source, BOOL links) {
    NSAttributedString *parsed = chatMarkdown(source);
    __block NSInteger previousItem = 0;
    [parsed enumerateAttribute:NSPresentationIntentAttributeName inRange:NSMakeRange(0, parsed.length)
        options:0 usingBlock:^(NSPresentationIntent *block, NSRange range, BOOL *stop) {
        NSPresentationIntent *parent = block.parentIntent;
        BOOL item = parent.intentKind == NSPresentationIntentKindListItem;
        BOOL quote = parent.intentKind == NSPresentationIntentKindBlockQuote;
        BOOL code = block.intentKind == NSPresentationIntentKindCodeBlock;
        BOOL cell = block.intentKind == NSPresentationIntentKindTableCell;
        BOOL heading = block.intentKind == NSPresentationIntentKindHeader;
        CGFloat size = heading ? (block.headerLevel <= 2 ? 16 : 15) : 14;
        NSFontWeight weight = heading || parent.intentKind == NSPresentationIntentKindTableHeaderRow
            ? NSFontWeightSemibold : NSFontWeightRegular;
        NSMutableParagraphStyle *style = [NSMutableParagraphStyle new];
        style.tailIndent = -7; // Keep the overlay scroller clear of the last glyph.
        style.lineSpacing = code ? 2 : 3;
        style.paragraphSpacing = code ? 0 : item || cell ? 3 : heading ? 5 : 10;
        style.paragraphSpacingBefore = heading && range.location ? 5 : 0;
        if (quote) style.headIndent = style.firstLineHeadIndent = 12;
        NSDictionary *base = @{NSFontAttributeName:[NSFont systemFontOfSize:size weight:weight],
            NSForegroundColorAttributeName:quote ? NSColor.secondaryLabelColor : NSColor.labelColor,
            NSParagraphStyleAttributeName:style};
        if (item) {
            NSString *prefix = parent.parentIntent.intentKind == NSPresentationIntentKindOrderedList
                ? [NSString stringWithFormat:@"%ld. ", (long)parent.ordinal] : @"•  ";
            CGFloat indent = MIN(4, MAX(0, block.indentationLevel - 1)) * 14;
            style.headIndent = indent + ceil([prefix sizeWithAttributes:base].width);
            style.firstLineHeadIndent = previousItem == parent.identity ? style.headIndent : indent;
            if (previousItem != parent.identity)
                [text appendAttributedString:[[NSAttributedString alloc] initWithString:prefix attributes:base]];
            previousItem = parent.identity;
        }
        [parsed enumerateAttributesInRange:range options:0 usingBlock:^(NSDictionary *runAttrs, NSRange run, BOOL *stopRun) {
            NSInlinePresentationIntent intent = [runAttrs[NSInlinePresentationIntentAttributeName] unsignedIntegerValue];
            NSString *part = (intent & NSInlinePresentationIntentSoftBreak) ? @"\n" : [parsed.string substringWithRange:run];
            NSMutableDictionary *attrs = base.mutableCopy;
            BOOL bold = (intent & NSInlinePresentationIntentStronglyEmphasized) != 0;
            if (code || (intent & NSInlinePresentationIntentCode)) {
                attrs[NSFontAttributeName] = [NSFont monospacedSystemFontOfSize:size - 1 weight:bold ? NSFontWeightSemibold : weight];
                attrs[NSBackgroundColorAttributeName] = NSColor.quaternaryLabelColor;
            } else if (bold) attrs[NSFontAttributeName] = [NSFont systemFontOfSize:size weight:NSFontWeightSemibold];
            if (links && !code && !runAttrs[NSAttachmentAttributeName] && !runAttrs[NSImageURLAttributeName]) {
                NSURL *url = chatWebURL(runAttrs[NSLinkAttributeName]);
                if (url) {
                    attrs[NSLinkAttributeName] = url;
                    attrs[NSForegroundColorAttributeName] = NSColor.linkColor;
                    if (!bold && !(intent & NSInlinePresentationIntentCode))
                        attrs[NSFontAttributeName] = [NSFont systemFontOfSize:size weight:NSFontWeightMedium];
                }
            }
            if (intent & NSInlinePresentationIntentEmphasized) attrs[NSObliquenessAttributeName] = @0.16;
            if (intent & NSInlinePresentationIntentStrikethrough) attrs[NSStrikethroughStyleAttributeName] = @(NSUnderlineStyleSingle);
            [text appendAttributedString:[[NSAttributedString alloc] initWithString:part attributes:attrs]];
        }];
        NSString *separator = @"\n";
        if (cell && NSMaxRange(range) < parsed.length) {
            NSPresentationIntent *next = [parsed attribute:NSPresentationIntentAttributeName
                atIndex:NSMaxRange(range) effectiveRange:NULL];
            if (next.parentIntent.identity == parent.identity) separator = @"  ·  ";
        }
        if (![text.string hasSuffix:@"\n"])
            [text appendAttributedString:[[NSAttributedString alloc] initWithString:separator attributes:base]];
    }];
}

@implementation CoBotChat {
    CoBotPanel *_panel;
    CoBotPaper *_paper;
    NSImageView *_portrait;
    NSTextField *_name, *_placeholder, *_note, *_activity;
    NSSegmentedControl *_tabs;
    NSScrollView *_feed, *_input;
    NSView *_previews;
    NSTextView *_history;
    CoBotEditor *_editor;
    NSButton *_send, *_stop, *_speak, *_mic;
    NSSpeechSynthesizer *_voice;
    NSDictionary *_view;
    NSArray *_files;
    NSArray *_images, *_pausedImages;
    NSString *_pausedText;
    NSArray *_pausedFiles;
    NSString *_pending, *_confirm, *_nickname, *_speakingID;
    NSImage *_image;
    NSUInteger _draftStart;
    BOOL _zh, _talk, _pinned;
}

- (BOOL)visible { return _panel.visible; }
- (BOOL)enabled { return [_view[@"enabled"] boolValue]; }
- (BOOL)running { return [_view[@"running"] boolValue]; }

- (void)configure:(NSDictionary *)setup {
    BOOL zh = [setup[@"lang"] isEqual:@"zh"];
    BOOL rebuild = _panel && _zh != zh;
    _zh = zh;
    _talk = [setup[@"options"][@"talk"] boolValue];
    if (!_talk) [_voice stopSpeaking];
    NSString *name = setup[@"options"][@"nickname"];
    _draftStart = 0;
    _nickname = name.length ? name : @"CoBot";
    NSString *base64 = [setup[@"portrait"] componentsSeparatedByString:@","].lastObject;
    _image = base64 ? [[NSImage alloc] initWithData:[[NSData alloc] initWithBase64EncodedString:base64 options:0]] : nil;
    if (rebuild) [self close];
    _portrait.image = _image;
    _name.stringValue = _nickname;
}

- (void)build:(NSSize)size {
    CGFloat w = size.width, h = size.height;
    NSRect bounds = NSMakeRect(0, 0, w, h);
    _panel = [[CoBotPanel alloc] initWithContentRect:bounds
        styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel
        backing:NSBackingStoreBuffered defer:NO];
    _panel.chat = self;
    _panel.title = _zh ? @"CoBot 小助手" : @"CoBot Assistant";
    _panel.backgroundColor = NSColor.clearColor;
    _panel.opaque = NO;
    _panel.hasShadow = YES;
    _panel.hidesOnDeactivate = NO;
    _panel.releasedWhenClosed = NO;
    _panel.becomesKeyOnlyIfNeeded = YES;
    _panel.level = NSFloatingWindowLevel;
    _panel.collectionBehavior = NSWindowCollectionBehaviorMoveToActiveSpace |
        NSWindowCollectionBehaviorFullScreenAuxiliary | NSWindowCollectionBehaviorIgnoresCycle;
    _paper = [[CoBotPaper alloc] initWithFrame:bounds];
    _paper.chat = self;
    [_paper registerForDraggedTypes:@[NSPasteboardTypeFileURL]];
    _panel.contentView = _paper;

    _portrait = [[NSImageView alloc] initWithFrame:NSMakeRect(16, h-39, 28, 28)];
    _portrait.imageScaling = NSImageScaleProportionallyUpOrDown;
    _portrait.image = _image;
    _name = chatLabel(_nickname, 15, NSFontWeightSemibold, NSColor.labelColor, NSMakeRect(52, h-34, w-210, 19));
    _speak = chatButton(_zh ? @"朗读最新回复" : @"Read latest reply", @"speaker.wave.2",
        self, @selector(speak), NSMakeRect(w-122, h-39, 32, 28));
    NSButton *expand = chatButton(_zh ? @"打开 CoBot" : @"Open CoBot", @"arrow.up.right.square",
        self, @selector(expand), NSMakeRect(w-84, h-39, 32, 28));
    NSButton *dismiss = chatButton(_zh ? @"关闭" : @"Close", @"xmark", self, @selector(close),
        NSMakeRect(w-46, h-39, 32, 28));
    _tabs = [NSSegmentedControl segmentedControlWithLabels:(_zh ? @[@"对话", @"任务"] :
        @[@"Chat", @"Tasks"]) trackingMode:NSSegmentSwitchTrackingSelectOne target:self action:@selector(switchTab)];
    _tabs.segmentDistribution = NSSegmentDistributionFillEqually;
    _tabs.frame = NSMakeRect(14, h-78, w-28, 28);
    _tabs.selectedSegment = 0;
    _feed = chatScroll(NSMakeRect(12, 118, w-24, h-205));
    _history = [[NSTextView alloc] initWithFrame:_feed.bounds];
    chatText(_history, _feed);
    _history.editable = NO;
    _history.selectable = YES;
    _history.delegate = self;
    _history.displaysLinkToolTips = YES;
    _history.linkTextAttributes = @{ NSForegroundColorAttributeName:NSColor.linkColor,
        NSCursorAttributeName:NSCursor.pointingHandCursor };
    _history.accessibilityLabel = _zh ? @"最近对话" : @"Recent messages";
    _history.textContainerInset = NSMakeSize(6, 4);
    _input = chatScroll(NSMakeRect(24, 52, w-48, 44));
    _editor = [[CoBotEditor alloc] initWithFrame:_input.bounds];
    chatText(_editor, _input);
    _editor.delegate = self;
    _editor.chat = self;
    [_editor registerForDraggedTypes:@[NSPasteboardTypeFileURL]];
    _previews = [[NSView alloc] initWithFrame:NSMakeRect(24, 100, w-48, 56)];
    _placeholder = chatLabel(_zh ? @"发消息、粘贴图片或拖入工作区文件" : @"Message, paste an image or drop a workspace file",
        14, NSFontWeightRegular, NSColor.placeholderTextColor, NSMakeRect(23, 74, w-46, 23));
    _editor.accessibilityLabel = _placeholder.stringValue;
    _mic = chatButton(_zh ? @"使用 macOS 听写" : @"Use macOS Dictation", @"mic",
        self, @selector(dictate), NSMakeRect(18, 17, 31, 30));
    _mic.toolTip = _zh ? @"点击使用系统听写。也可以在辅助功能中开启「语音控制」。" :
        @"Start macOS Dictation. For hands-free use, turn on Voice Control in Accessibility.";
    _note = chatLabel(@"", 11, NSFontWeightRegular, NSColor.secondaryLabelColor, NSMakeRect(53, 24, w-157, 15));
    _stop = chatButton(_zh ? @"停止回复" : @"Stop reply", @"stop.circle", self, @selector(stop),
        NSMakeRect(w-88, 16, 32, 32));
    _send = chatButton(_zh ? @"发送" : @"Send", @"arrow.up.circle.fill", self,
        @selector(send), NSMakeRect(w-52, 15, 34, 34));
    _send.symbolConfiguration = [NSImageSymbolConfiguration configurationWithPointSize:23 weight:NSFontWeightMedium];
    _send.contentTintColor = NSColor.controlAccentColor;
    _activity = chatLabel(@"", 12, NSFontWeightRegular, NSColor.secondaryLabelColor, NSMakeRect(17, 10, w-34, 18));
    for (NSView *view in @[_portrait, _name, _speak, expand, dismiss, _tabs, _feed, _placeholder,
                           _input, _previews, _mic, _note, _send, _stop, _activity]) [_paper addSubview:view];
}

- (void)expand {
    [self close];
    if (_openCoBot) _openCoBot();
}

// A fullscreen app can temporarily obscure CoBot while the user is typing.
// Keep just the unsent composition in memory. Never replay an in-flight send.
- (void)suspend {
    if (!_panel) return;
    NSString *text = [_pending isEqual:@"send"] ? nil : [_editor.string copy];
    NSArray *files = text.length ? [_files copy] : nil;
    NSArray *images = text ? _images : nil;
    [self close];
    _pausedText = text;
    _pausedFiles = files;
    _pausedImages = images;
}

- (void)close {
    _draftStart = 0;
    _pausedText = nil;
    _pausedFiles = nil;
    _pausedImages = nil;
    if (!_panel) return;
    [_panel orderOut:nil];
    [_voice stopSpeaking];
    _voice.delegate = nil;
    _voice = nil;
    _speakingID = nil;
    _history.string = @"";
    _editor.string = @"";
    _feed.documentView = nil;
    _files = nil;
    _images = nil;
    _previews.subviews = @[];
    _previews = nil;
    _view = nil;
    _confirm = nil;
    _pending = nil;
    _panel.contentView = nil;
    _paper = nil;
    _panel = nil;
    emit(@{@"type":@"panel", @"visible":@NO});
}

- (void)moveTo:(NSRect)pet {
    if (!_panel) return;
    NSRect area = (NSScreen.mainScreen ?: NSScreen.screens.firstObject).visibleFrame;
    for (NSScreen *screen in NSScreen.screens) if (NSPointInRect(NSMakePoint(NSMidX(pet), NSMidY(pet)), screen.frame))
        area = screen.visibleFrame;
    NSSize size = _panel.frame.size;
    CGFloat x = NSMinX(pet) - size.width - 10;
    if (x < NSMinX(area)) x = NSMaxX(pet) + 10;
    CGFloat y = NSMidY(pet) - size.height / 2;
    [_panel setFrameOrigin:NSMakePoint(round(MAX(NSMinX(area), MIN(NSMaxX(area) - size.width, x))),
        round(MAX(NSMinY(area), MIN(NSMaxY(area) - size.height, y))))];
}

- (void)showAt:(NSRect)petFrame tab:(NSString *)tab {
    BOOL opening = !_panel;
    if (opening) {
        [self build:NSMakeSize(408, 496)];
        if (_pausedText.length) {
            _editor.string = _pausedText;
            _editor.selectedRange = NSMakeRange(_pausedText.length, 0);
            _files = _pausedFiles;
        }
        if (_pausedImages.count) [self setImages:_pausedImages];
        _pausedText = nil;
        _pausedFiles = nil;
        _pausedImages = nil;
    }
    [self moveTo:petFrame];
    [_panel orderFrontRegardless];
    if (opening) emit(@{@"type":@"panel", @"visible":@YES});
    _tabs.selectedSegment = [tab isEqual:@"tasks"] ? 1 : 0;
    [self switchTab];
}

- (void)layoutFeed {
    BOOL composing = _tabs.selectedSegment == 0;
    _previews.hidden = !composing || !_images.count;
    _paper.composerHeight = composing ? 94 + (_previews.hidden ? 0 : 56) : 0;
    _paper.needsDisplay = YES;
    NSSize s = _paper.frame.size;
    CGFloat bottom = composing ? 24 + _paper.composerHeight : 32;
    _feed.frame = NSMakeRect(12, bottom, s.width - 24, s.height - 87 - bottom);
}

- (void)switchTab {
    BOOL composing = _tabs.selectedSegment == 0;
    _draftStart = 0;
    [self layoutFeed];
    _activity.hidden = composing;
    for (NSView *v in @[_input, _send, _note, _mic]) v.hidden = !composing;
    _confirm = nil;
    if (!composing) _history.string = @"";
    _feed.documentView = composing ? _history : [CoBotFlippedView new];
    _pinned = YES;
    [self render];
    if (composing) {
        [_panel makeKeyWindow];
        [_panel makeFirstResponder:_editor];
    }
}

// The editor, user text and unfinished drafts never activate links.
- (void)transcript {
    NSRect visible = _feed.documentVisibleRect;
    BOOL follow = _pinned || NSMaxY(visible) >= NSMaxY(_history.bounds) - 16;
    _pinned = NO;
    NSRange selection = _history.selectedRange;
    // A streaming update may arrive every 180 ms. Reuse the already laid out
    // messages only while the full permission-filtered history is unchanged.
    NSUInteger keep = _draftStart;
    NSMutableAttributedString *text = [[NSMutableAttributedString alloc] init];
    void (^append)(NSString *, BOOL, BOOL) = ^(NSString *value, BOOL user, BOOL label) {
        NSMutableParagraphStyle *style = [[NSMutableParagraphStyle alloc] init];
        style.alignment = user ? NSTextAlignmentRight : NSTextAlignmentLeft;
        style.lineSpacing = 2;
        style.paragraphSpacing = label ? 3 : 4;
        style.paragraphSpacingBefore = label && (keep || text.length) ? 9 : 0;
        style.tailIndent = -7;
        if (user) style.firstLineHeadIndent = style.headIndent = 24;
        NSFont *font = label ? [NSFont systemFontOfSize:12 weight:NSFontWeightSemibold] :
            [NSFont systemFontOfSize:14];
        NSColor *color = label ? NSColor.secondaryLabelColor : NSColor.labelColor;
        [text appendAttributedString:[[NSAttributedString alloc] initWithString:[value stringByAppendingString:@"\n"]
            attributes:@{ NSFontAttributeName:font, NSForegroundColorAttributeName:color, NSParagraphStyleAttributeName:style }]];
    };
    if (self.enabled) {
        if (!keep) for (NSDictionary *m in _view[@"messages"]) {
            BOOL user = [m[@"role"] isEqual:@"user"];
            append(user ? (_zh ? @"我" : @"You") : _nickname, user, YES);
            if (user) {
                if ([m[@"text"] length]) append(m[@"text"], YES, NO);
                if ([m[@"imageCount"] integerValue] > 0)
                    append([NSString stringWithFormat:_zh ? @"[图片 × %@]" : @"[Images × %@]", m[@"imageCount"]], YES, NO);
            } else chatReply(text, m[@"text"], [m[@"links"] boolValue] &&
                ([m[@"role"] isEqual:@"assistant"] || [m[@"role"] isEqual:@"notification"]));
        }
        if (self.running) {
            _draftStart = keep + text.length;
            append(_nickname, NO, YES);
            chatReply(text, [_view[@"draft"] length] ? _view[@"draft"] : (_zh ? @"思考中…" : @"Thinking…"), NO);
        }
    }
    if (!text.length) {
        append(_nickname, NO, YES);
        append(!_view ? (_zh ? @"正在连接…" : @"Connecting…") :
            !self.enabled ? (_zh ? @"请在 DSH 中启用 CoBot 小助手。" : @"Open DSH to enable CoBot.") :
            (_zh ? @"有什么需要我帮忙的？" : @"What can I help you with?"), NO, NO);
    }
    [text deleteCharactersInRange:NSMakeRange(text.length - 1, 1)];
    [_history.textStorage replaceCharactersInRange:NSMakeRange(keep, _history.string.length-keep) withAttributedString:text];
    [_history.layoutManager ensureLayoutForTextContainer:_history.textContainer];
    if (selection.length && NSMaxRange(selection) <= _history.string.length) [_history setSelectedRange:selection];
    if (follow) [_history scrollRangeToVisible:NSMakeRange(_history.string.length, 0)];
    else [_history scrollPoint:visible.origin];
}

- (NSString *)status:(NSString *)value {
    NSDictionary *labels = _zh ?
        @{@"creating":@"创建中", @"active":@"进行中", @"queued":@"排队中", @"running":@"执行中",
          @"stopping":@"停止中", @"stopped":@"已停止", @"complete":@"已完成", @"ended":@"已结束",
          @"failed":@"失败", @"blocked":@"受阻", @"waiting":@"待确认", @"resume_required":@"待恢复",
          @"paused":@"已暂停", @"uncertain":@"待核实", @"unsent":@"未发送", @"cancelled":@"已取消"} :
        @{@"resume_required":@"Resume needed"};
    return labels[value] ?: value.capitalizedString;
}

- (void)list {
    CoBotFlippedView *doc = (CoBotFlippedView *)_feed.documentView;
    NSArray *rows = _view[@"tasks"];
    CGFloat y = 8, width = _feed.contentSize.width;
    doc.subviews = @[];
    if (self.enabled) for (NSDictionary *row in rows) {
        NSString *title = row[@"title"];
        BOOL canCancel = [row[@"active"] boolValue];
        if (canCancel) {
            NSButton *cancel = chatButton([_confirm isEqual:row[@"id"]] ? (_zh ? @"确认取消" : @"Confirm") :
                (_zh ? @"取消" : @"Cancel"), nil, self, @selector(cancelItem:), NSMakeRect(width-96,y-4,84,26));
            cancel.identifier = row[@"id"];
            cancel.enabled = !_pending;
            [doc addSubview:cancel];
        }
        NSTextField *headline = chatLabel(title, 13, NSFontWeightSemibold, NSColor.labelColor,
            NSMakeRect(6, y, width-(canCancel ? 106 : 19), 20));
        headline.toolTip = title;
        [doc addSubview:headline];
        y += 22;
        if (![row[@"projects"] count]) {
            [doc addSubview:chatLabel([self status:row[@"status"]],
                12, NSFontWeightRegular, NSColor.secondaryLabelColor, NSMakeRect(6, y, width-19, 18))];
            y += 20;
        }
        for (NSDictionary *project in row[@"projects"]) {
            NSString *status = [self status:project[@"status"]];
            NSString *caption = [project[@"workspace"] isEqual:project[@"title"]] ? project[@"title"] :
                [NSString stringWithFormat:@"%@ · %@", project[@"workspace"], project[@"title"]];
            NSTextField *detail = chatLabel(caption, 12, NSFontWeightRegular, NSColor.secondaryLabelColor,
                NSMakeRect(6, y, width-116, 19));
            detail.toolTip = caption;
            [doc addSubview:detail];
            NSTextField *state = chatLabel(status, 12, NSFontWeightMedium, NSColor.controlAccentColor,
                NSMakeRect(width-105, y, 90, 19));
            state.alignment = NSTextAlignmentRight;
            [doc addSubview:state];
            y += 21;
        }
        y += 10;
        NSBox *line = [[NSBox alloc] initWithFrame:NSMakeRect(6, y, width-20, 1)];
        line.boxType = NSBoxSeparator;
        [doc addSubview:line];
        y += 13;
    }
    doc.frame = NSMakeRect(0, 0, width, MAX(y, _feed.contentSize.height));
    if (!rows.count) {
        NSString *empty = !_view ? (_zh ? @"正在连接…" : @"Connecting…") :
            !self.enabled ? (_zh ? @"请在 DSH 中启用 CoBot 小助手" : @"Open DSH to enable CoBot") :
            (_zh ? @"暂无任务" : @"No recent tasks");
        NSTextField *label = chatLabel(empty, 14, NSFontWeightMedium, NSColor.secondaryLabelColor,
            NSMakeRect(0, _feed.contentSize.height / 2 - 9, width, 20));
        label.alignment = NSTextAlignmentCenter;
        [doc addSubview:label];
    }
}

- (void)render {
    if (_tabs.selectedSegment == 0) [self transcript];
    else [self list];
    [self updateControls];
}

- (void)note:(NSString *)text {
    _note.stringValue = _activity.stringValue = text;
    _note.toolTip = _activity.toolTip = text;
}

- (void)updateControls {
    BOOL chat = _tabs.selectedSegment == 0;
    BOOL canSend = !_pending && self.enabled;
    NSUInteger length = [_editor.string stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet].length;
    _stop.hidden = !chat || !self.running;
    _send.enabled = chat && canSend && (length || _images.count) && _editor.string.length <= 24000;
    for (NSView *v in _previews.subviews) if ([v isKindOfClass:NSButton.class]) [(NSButton *)v setEnabled:canSend];
    _mic.enabled = _stop.enabled = canSend;
    _editor.editable = self.enabled && ![_pending isEqual:@"send"];
    _placeholder.hidden = !chat || _editor.string.length;
    _speak.enabled = [self lastReply] != nil || _voice.speaking;
    if (_pending) [self note:_zh ? @"处理中…" : @"Working…"];
    else if (_editor.string.length > 24000) [self note:_zh ? @"消息过长" : @"Message too long"];
    else if (self.running && chat) [self note:_zh ? @"可以随时补充要求" : @"Send a follow-up"];
    else [self note:@""];
}

- (void)textDidChange:(NSNotification *)change { [self updateControls]; }
- (void)openSource:(NSURL *)url {
    if (![NSWorkspace.sharedWorkspace openURL:url])
        [self note:_zh ? @"无法打开链接" : @"Could not open link"];
}

- (BOOL)textView:(NSTextView *)text clickedOnLink:(id)link atIndex:(NSUInteger)index {
    // Only honor a link that is still in the visible, authorized transcript.
    if (text == _history && self.visible && self.enabled && _feed.documentView == text && index < text.string.length) {
        NSURL *url = chatWebURL(link);
        if (url && [url isEqual:[text.textStorage attribute:NSLinkAttributeName atIndex:index effectiveRange:NULL]])
            [self openSource:url];
    }
    return YES;
}

- (BOOL)textView:(NSTextView *)text doCommandBySelector:(SEL)selector {
    if (text != _editor || text.hasMarkedText) return NO;
    if (selector == @selector(insertNewline:)) {
        if (NSApp.currentEvent.modifierFlags & NSEventModifierFlagShift) [text insertNewlineIgnoringFieldEditor:self];
        else [self send];
        return YES;
    }
    if (selector == @selector(cancelOperation:)) { [self close]; return YES; }
    return NO;
}

- (void)setImages:(NSArray *)images {
    _images = images;
    _placeholder.stringValue = images.count ? (_zh ? @"添加说明（可选）" : @"Add a message (optional)") : _editor.accessibilityLabel;
    _previews.subviews = @[];
    for (NSUInteger i = 0; i < images.count; i++) {
        CGFloat x = i * 86;
        NSImageView *preview = [[NSImageView alloc] initWithFrame:NSMakeRect(x, 4, 54, 48)];
        preview.image = images[i][@"preview"];
        preview.imageScaling = NSImageScaleProportionallyUpOrDown;
        [_previews addSubview:preview];
        NSString *title = [NSString stringWithFormat:_zh ? @"移除图片 %lu" : @"Remove image %lu", i + 1];
        NSButton *remove = chatButton(title, @"xmark.circle.fill", self, @selector(removeImage:),
            NSMakeRect(x+52, 33, 20, 20));
        remove.tag = i;
        [_previews addSubview:remove];
    }
    [self layoutFeed];
    [self updateControls];
}

- (void)removeImage:(NSButton *)button {
    if (_pending || button.superview != _previews) return;
    NSMutableArray *images = _images.mutableCopy;
    [images removeObjectAtIndex:button.tag];
    [self setImages:images];
    [_panel makeFirstResponder:_editor];
}

- (BOOL)pasteImages:(NSPasteboard *)pasteboard {
    if (!self.enabled || !_editor.editable || _tabs.selectedSegment != 0) return NO;
    NSArray *types = @[NSPasteboardTypePNG, @"public.jpeg", @"org.webmproject.webp", @"com.compuserve.gif", NSPasteboardTypeTIFF];
    NSMutableArray *images = _images.mutableCopy ?: [NSMutableArray array];
    NSUInteger remaining = 8 * 1024 * 1024;
    for (NSDictionary *image in images) remaining -= [image[@"bytes"] unsignedIntegerValue];
    for (NSPasteboardItem *item in pasteboard.pasteboardItems) @autoreleasepool {
        if ([item.types containsObject:NSPasteboardTypeFileURL]) continue;
        NSString *type = [item availableTypeFromArray:types];
        if (!type) continue;
        BOOL limit = images.count >= 4;
        NSData *bytes = limit ? nil : [item dataForType:type];
        if (![type isEqual:NSPasteboardTypeTIFF] && bytes.length > remaining) limit = YES;
        CGImageSourceRef source = !limit && bytes ? CGImageSourceCreateWithData((__bridge CFDataRef)bytes, NULL) : NULL;
        NSDictionary *image = source ? chatImage(source, bytes, remaining, &limit) : nil;
        if (source) CFRelease(source);
        if (!image) {
            [self note:limit ? (_zh ? @"最多 4 张，共 8 MiB，每张 6400 万像素" : @"Up to 4 images, 8 MiB total, 64 MP each")
                             : (_zh ? @"无法读取图片" : @"Cannot read this image")];
            return YES;
        }
        [images addObject:image];
        remaining -= [image[@"bytes"] unsignedIntegerValue];
    }
    if (images.count == _images.count) return NO;
    [self setImages:images];
    return YES;
}

// Never interpret a dropped file as a new request. The user reviews the
// validated @tokens in the composer and chooses when to send.
- (void)perform:(NSDictionary *)request {
    if (!_panel || _pending) return;
    if ([NSJSONSerialization dataWithJSONObject:request options:0 error:nil].length > 256 * 1024) {
        [self note:_zh ? @"请减少文字或文件数量" : @"Use fewer files or a shorter message"];
        return;
    }
    _pending = request[@"type"];
    [self updateControls];
    // Keep the 256 KiB cap on text and references separate from the
    // already-bounded image data. Only send it on explicit submission.
    if ([_pending isEqual:@"send"] && _images.count) {
        NSMutableDictionary *payload = request.mutableCopy;
        payload[@"images"] = [_images valueForKey:@"url"];
        emit(payload);
    } else emit(request);
}

- (void)drop:(NSArray<NSString *> *)paths {
    if (!_panel || _pending || !paths.count) return;
    _tabs.selectedSegment = 0;
    [self switchTab];
    if (paths.count > 20) { [self note:_zh ? @"一次最多 20 个文件" : @"Drop up to 20 files"]; return; }
    [self perform:@{@"type":@"drop", @"paths":paths}];
}

- (void)send {
    if (!_send.enabled || _editor.hasMarkedText || _tabs.selectedSegment != 0) return;
    NSMutableArray *files = [NSMutableArray array];
    for (NSDictionary *file in _files) if ([_editor.string containsString:file[@"token"]]) [files addObject:file];
    [self perform:@{@"type":@"send", @"text":_editor.string, @"files":files}];
}

- (void)stop { if (self.running) [self perform:@{@"type":@"cancel"}]; }

- (void)cancelItem:(NSButton *)sender {
    if (_pending || !self.enabled) return;
    if (![_confirm isEqual:sender.identifier]) {
        _confirm = sender.identifier;
    } else {
        _confirm = nil;
        [self perform:@{@"type":@"cancelTask", @"id":sender.identifier}];
    }
    [self list];
}

- (void)dictate {
    if (!_mic.enabled) return;
    [_panel makeKeyWindow];
    [_panel makeFirstResponder:_editor];
    // Ask the system to start Dictation only on explicit user input.
    if (![NSApp sendAction:NSSelectorFromString(@"startDictation:") to:nil from:_mic])
        [self note:_zh ? @"请在系统设置中开启听写" : @"Enable Dictation in Settings"];
}

- (NSDictionary *)lastReply {
    for (NSDictionary *m in [_view[@"messages"] reverseObjectEnumerator])
        if ([m[@"role"] isEqual:@"assistant"] && [m[@"text"] length]) return m;
    return nil;
}

- (void)setSpeaking:(BOOL)speaking {
    NSString *symbol = speaking ? @"speaker.slash" : @"speaker.wave.2";
    NSString *title = speaking ? (_zh ? @"停止朗读" : @"Stop reading") : (_zh ? @"朗读最新回复" : @"Read latest reply");
    _speak.image = [NSImage imageWithSystemSymbolName:symbol accessibilityDescription:title];
    _speak.accessibilityLabel = _speak.toolTip = title;
    if (!speaking) _speakingID = nil;
}

- (void)speak {
    if (_voice.speaking) { [_voice stopSpeaking]; [self setSpeaking:NO]; return; }
    NSDictionary *message = [self lastReply];
    if (!message || !self.visible) return;
    // Square brackets delimit macOS speech synthesizer commands. Do not
    // let untrusted message contents change the voice or playback behavior.
    NSString *text = [chatMarkdown(message[@"text"]).string stringByReplacingOccurrencesOfString:@"[" withString:@" "];
    if (!_voice) {
        NSString *voice = nil;
        for (NSString *name in NSSpeechSynthesizer.availableVoices) {
            NSDictionary *info = [NSSpeechSynthesizer attributesForVoice:name];
            if ([info[NSVoiceLocaleIdentifier] hasPrefix:_zh ? @"zh" : @"en"]) { voice = name; break; }
        }
        _voice = [[NSSpeechSynthesizer alloc] initWithVoice:voice];
        _voice.delegate = self;
    }
    if ([_voice startSpeakingString:text]) {
        _speakingID = message[@"id"];
        [self setSpeaking:YES];
    } else [self note:_zh ? @"朗读不可用" : @"Speech unavailable"];
}

- (void)speechSynthesizer:(NSSpeechSynthesizer *)sender didFinishSpeaking:(BOOL)finished {
    if (sender == _voice && !sender.speaking) [self setSpeaking:NO];
}

- (void)receive:(NSDictionary *)message {
    if (!_panel) return;
    if ([message[@"type"] isEqual:@"view"]) {
        NSDictionary *old = [self lastReply];
        BOOL first = !_view || !self.enabled;
        if ([_view isEqual:message]) return;
        BOOL sameList = _tabs.selectedSegment && self.enabled && [message[@"enabled"] boolValue] &&
            [_view[@"tasks"] isEqual:message[@"tasks"]];
        if (![message[@"enabled"] boolValue] || ![message[@"running"] boolValue] ||
            ![_view[@"messages"] isEqual:message[@"messages"]]) _draftStart = 0;
        _view = message;
        NSDictionary *latest = [self lastReply];
        if (_speakingID && ![_speakingID isEqual:latest[@"id"]]) [_voice stopSpeaking];
        if (!self.enabled) {
            _files = nil;
            _editor.string = @"";
            _pending = nil;
            [self setImages:nil];
            [_voice stopSpeaking];
        }
        if (sameList) [self updateControls];
        else [self render];
        if (message[@"error"]) [self note:_zh ? @"暂时无法连接 CoBot" : @"Can't reach CoBot"];
        if (first && self.enabled && _tabs.selectedSegment == 0) [_panel makeFirstResponder:_editor];
        if (_talk && !first && _tabs.selectedSegment == 0 &&
            latest && [latest[@"id"] longLongValue] > [old[@"id"] longLongValue] &&
            latest == [_view[@"messages"] lastObject]) [self speak];
        return;
    }
    if (![message[@"type"] isEqual:@"result"] || ![_pending isEqual:message[@"op"]]) return;
    NSString *op = _pending;
    _pending = nil;
    if ([message[@"ok"] boolValue]) {
        if ([op isEqual:@"send"]) {
            _editor.string = @"";
            _files = nil;
            [self setImages:nil];
            _pinned = YES;
        } else if ([op isEqual:@"drop"]) {
            NSMutableArray *files = [NSMutableArray array];
            for (NSDictionary *file in _files) if ([_editor.string containsString:file[@"token"]]) [files addObject:file];
            NSMutableString *text = [_editor.string mutableCopy];
            for (NSDictionary *file in message[@"files"]) {
                if ([files containsObject:file]) continue;
                [files addObject:file];
                if (text.length) [text appendString:@" "];
                [text appendFormat:@"%@ ", file[@"token"]];
            }
            if (files.count <= 20 && text.length <= 24000) {
                _files = files;
                _editor.string = text;
                [_editor setSelectedRange:NSMakeRange(text.length, 0)];
                [_editor scrollRangeToVisible:_editor.selectedRange];
            } else {
                [self updateControls];
                [self note:_zh ? @"文件或文字过多" : @"Too many files or characters"];
                return;
            }
        }
    }
    [self render];
    if (![message[@"ok"] boolValue]) {
        NSString *error = message[@"error"];
        if ([error isEqual:@"file_unavailable"]) [self note:_zh ? @"请使用已授权工作区内的有效文件" : @"Check workspace file access"];
        else if ([error isEqual:@"assistant_disabled"]) [self note:_zh ? @"请先启用 CoBot" : @"Enable CoBot first"];
        else if ([error isEqual:@"model_unavailable"]) [self note:_zh ? @"请检查模型设置" : @"Check the model settings"];
        else if ([error isEqual:@"model_image_unsupported"]) [self note:_zh ? @"当前模型不支持图片" : @"This model cannot read images"];
        else if ([error isEqual:@"image_limit"]) [self note:_zh ? @"请减少图片数量或缩小图片" : @"Use fewer or smaller images"];
        else if ([error isEqual:@"image_invalid"]) [self note:_zh ? @"无法读取图片" : @"Cannot read this image"];
        else if ([error isEqual:@"image_unavailable"]) [self note:_zh ? @"图片服务暂不可用" : @"Image service unavailable"];
        else [self note:_zh ? @"操作失败，请重试" : @"Could not complete. Try again."];
    }
    if (_tabs.selectedSegment == 0 && ![_editor hasMarkedText]) [_panel makeFirstResponder:_editor];
}
@end

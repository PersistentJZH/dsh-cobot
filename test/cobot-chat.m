// Run on macOS from the repo root. Tests an isolated panel using local messages.
// clang -fobjc-arc -framework Cocoa test/cobot-chat.m -o "$tmp/chat" && "$tmp/chat"
// COBOT_CHAT_PREVIEW may point to an existing directory for synthetic screenshots.
#import <Cocoa/Cocoa.h>
static NSMutableArray *events;
static void emit(NSDictionary *event) { [events addObject:event]; }
#import "../native/CoBotChat.h"

// Exercise NSTextView's own link dispatch without launching a browser.
@interface TestChat : CoBotChat
@property(nonatomic, strong) NSURL *opened;
@end
@implementation TestChat
- (void)openSource:(NSURL *)url { self.opened = url; }
@end

static void preview(CoBotChat *chat, NSString *name) {
    [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:.08]];
    NSString *dir = NSProcessInfo.processInfo.environment[@"COBOT_CHAT_PREVIEW"];
    if (!dir) return;
    NSPanel *win = [chat valueForKey:@"panel"];
    NSView *view = win.contentView;
    NSBitmapImageRep *rep = [view bitmapImageRepForCachingDisplayInRect:view.bounds];
    [view cacheDisplayInRect:view.bounds toBitmapImageRep:rep];
    NSData *data = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
    assert([data writeToFile:[dir stringByAppendingPathComponent:[name stringByAppendingString:@".png"]] atomically:YES]);
}

static NSFont *fontFor(NSTextView *history, NSString *value) {
    NSRange range = [history.string rangeOfString:value];
    assert(range.location != NSNotFound);
    return [history.textStorage attribute:NSFontAttributeName atIndex:range.location effectiveRange:NULL];
}

static void checkSources(TestChat *chat, NSPanel *panel, NSTextView *history) {
    NSString *reply = @"你提到的 [#1434](https://example.org/reviews/1434) 有更新了。"
        @"我对照了[修复记录](https://docs.example.org/fix)和[复测结果](https://qa.example.org/test?rev=2&lang=zh#notes)，"
        @"**带公式的单元格还没测**。\n\n"
        @"如果今天要把表格发给客户，我会先试一下样表里的 `金额` 列，确认导出的公式和计算结果都还在。";
    [chat receive:@{@"type":@"view", @"enabled":@YES, @"messages":@[
        @{@"role":@"notification", @"text":reply, @"links":@YES}]}];
    assert(!chat.opened && ![history.string containsString:@"https:"] && ![history.string containsString:@"]("]);
    assert(!history.automaticLinkDetectionEnabled && history.displaysLinkToolTips);
    NSArray *labels = @[@"#1434", @"修复记录", @"复测结果"];
    NSArray *urls = @[@"https://example.org/reviews/1434", @"https://docs.example.org/fix",
        @"https://qa.example.org/test?rev=2&lang=zh#notes"];
    for (NSUInteger i = 0; i < labels.count; i++) {
        NSRange range = [history.string rangeOfString:labels[i]], run;
        assert(range.location != NSNotFound);
        NSURL *link = [history.textStorage attribute:NSLinkAttributeName atIndex:range.location effectiveRange:&run];
        assert([link.absoluteString isEqual:urls[i]] && NSEqualRanges(range, run));
        [history clickedOnLink:link atIndex:range.location];
        assert([chat.opened isEqual:link]);
        chat.opened = nil;
    }
    // The Chinese glyphs may use a system fallback for the monospace font.
    assert([history.textStorage attribute:NSBackgroundColorAttributeName
        atIndex:[history.string rangeOfString:@"金额"].location effectiveRange:NULL]);
    assert(![chat textView:history doCommandBySelector:@selector(insertNewline:)]);
    panel.appearance = [NSAppearance appearanceNamed:NSAppearanceNameAqua];
    preview(chat, @"sources-light");
    panel.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
    preview(chat, @"sources-dark");
    NSString *unsafe = @"[文件](file:///etc/hosts) [其他](dsh://open) [相对](../readme) [登录](https://u:p@example.org/) "
        @"[脱敏](https://example.org/?token=%5BREDACTED%5D) ![图片](https://example.org/img.png) "
        @"`[代码](https://example.org)`";
    [chat receive:@{@"type":@"view", @"enabled":@YES, @"messages":@[
        @{@"role":@"assistant", @"text":unsafe, @"links":@YES},
        @{@"role":@"user", @"text":reply, @"links":@YES},
        @{@"role":@"notification", @"text":reply}]}];
    [history.textStorage enumerateAttributesInRange:NSMakeRange(0,history.string.length) options:0
        usingBlock:^(NSDictionary *attrs, NSRange range, BOOL *stop) {
        assert(!attrs[NSLinkAttributeName] && !attrs[NSAttachmentAttributeName] && !attrs[NSImageURLAttributeName]);
    }];
    [history clickedOnLink:[NSURL URLWithString:urls[0]] atIndex:0];
    assert(!chat.opened);
}

static void checkTranscript(CoBotChat *chat, NSPanel *panel, NSTextView *history) {
    NSString *input = @"搜索能限定在当前项目吗？";
    NSString *reply = @"## 已核实的发现\n\n\n### 1. `memory.search`\n\n"
        @"支持**按项目过滤**。\n结果包括以下信息。\n\n"
        @"- 来源与相关段落\n- 文件名和行号\n\n"
        @"### 2. 下一步\n\n请在当前项目中重试。";
    [chat receive:@{@"type":@"view", @"enabled":@YES, @"messages":@[
        @{@"role":@"user", @"text":input}, @{@"role":@"assistant", @"text":reply}]}];
    assert(!history.editable && history.selectable && [history.string containsString:input]);
    assert([history.string containsString:@"已核实的发现\n1. memory.search\n支持按项目过滤。\n结果包括以下信息。"]);
    assert([history.string containsString:@"•  来源与相关段落\n•  文件名和行号"]);
    assert(![history.string containsString:@"##"] && ![history.string containsString:@"\n\n"]);
    assert(fontFor(history, @"已核实的发现").pointSize > fontFor(history, @"结果包括").pointSize);
    assert(![fontFor(history, @"按项目过滤") isEqual:fontFor(history, @"结果包括")]);
    assert(fontFor(history, @"memory.search").isFixedPitch);
    [history scrollPoint:NSZeroPoint];
    panel.appearance = [NSAppearance appearanceNamed:NSAppearanceNameAqua];
    preview(chat, @"markdown-light");
    panel.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
    preview(chat, @"markdown-dark");

    NSString *code = @"  print('**保留**')\n\n\t# 注释\n";
    NSString *draft = [NSString stringWithFormat:@"1. *运行示例*\n2. 查看输出\n\n```py\n%@```\n\n"
        @"| 项目 | 结果 |\n| --- | --- |\n| 示例 | 通过 |", code];
    [chat receive:@{@"type":@"view", @"enabled":@YES, @"running":@YES, @"draft":draft}];
    assert([history.string containsString:@"1. 运行示例\n2. 查看输出"]);
    assert([history.string containsString:code] && fontFor(history, @"print").isFixedPitch);
    assert([history.string containsString:@"项目  ·  结果\n示例  ·  通过"]);
    preview(chat, @"markdown-code");
    NSString *raw = @"## **原文**\n\n`保留格式`";
    [chat receive:@{@"type":@"view", @"enabled":@YES, @"running":@YES,
        @"messages":@[@{@"role":@"user", @"text":raw}],
        @"draft":@"[说明](https://example.invalid) ![示例图](file:///missing.jpg) <b>HTML</b>"}];
    assert([history.string containsString:raw] && [history.string containsString:@"说明"]);
    [history.textStorage enumerateAttributesInRange:NSMakeRange(0,history.string.length) options:0
        usingBlock:^(NSDictionary *attrs, NSRange range, BOOL *stop) {
        assert(!attrs[NSLinkAttributeName] && !attrs[NSAttachmentAttributeName] && !attrs[NSImageURLAttributeName]);
    }];
    [chat receive:@{@"type":@"view", @"enabled":@YES, @"running":@YES, @"draft":@"保持安全 &#x202e; 方向"}];
    assert(![history.string containsString:@"\u202e"] && ![history.string containsString:raw]);
}

// Never read or replace the user's clipboard. Paste the fixture through a
// private pasteboard, including the TIFF representation used by AppKit.
static void checkImages(CoBotChat *chat, NSData *png) {
    NSPasteboard *board = NSPasteboard.pasteboardWithUniqueName;
    NSTextView *editor = [chat valueForKey:@"editor"];
    NSButton *send = [chat valueForKey:@"_send"];
    NSView *previews = [chat valueForKey:@"previews"];
    NSUInteger before = events.count;
    [board setString:@"text" forType:NSPasteboardTypeString];
    assert(![chat pasteImages:board]);
    [board clearContents];
    [board setData:png forType:NSPasteboardTypePNG];
    assert([chat pasteImages:board] && send.enabled && !previews.hidden);
    NSImageView *thumbnail = previews.subviews.firstObject;
    assert(thumbnail.image && !editor.string.length && events.count == before);
    [chat removeImage:previews.subviews.lastObject];
    assert(previews.hidden && !send.enabled);
    [board clearContents];
    [board setData:[[NSImage alloc] initWithData:png].TIFFRepresentation forType:NSPasteboardTypeTIFF];
    assert([chat pasteImages:board]);
    [chat send];
    assert(events.count == before + 1 && !editor.editable && ![chat pasteImages:board]);
    NSDictionary *sent = events.lastObject;
    assert([sent[@"type"] isEqual:@"send"] && ![sent[@"text"] length] && [sent[@"images"] count] == 1);
    assert([sent[@"images"][0] hasPrefix:@"data:image/png;base64,"]);
    [chat receive:@{@"type":@"result", @"op":@"send", @"ok":@NO, @"error":@"model_image_unsupported"}];
    assert(send.enabled && !previews.hidden && [[[chat valueForKey:@"note"] stringValue] containsString:@"模型"]);
    [board clearContents];
    [board setData:[NSData data] forType:NSPasteboardTypePNG];
    assert([chat pasteImages:board] && previews.subviews.count == 2);
    [board clearContents];
    [board setData:[NSMutableData dataWithLength:8 * 1024 * 1024] forType:NSPasteboardTypePNG];
    assert([chat pasteImages:board] && previews.subviews.count == 2 &&
        [[[chat valueForKey:@"note"] stringValue] containsString:@"8 MiB"]);
    [board clearContents];
    [board setData:png forType:NSPasteboardTypePNG];
    for (int i = 0; i < 4; i++) assert([chat pasteImages:board]);
    assert(previews.subviews.count == 8 && [[[chat valueForKey:@"note"] stringValue] containsString:@"4"]);
    [board releaseGlobally];
    [editor insertText:@"请对比图片" replacementRange:editor.selectedRange];
    preview(chat, @"images");
    [chat send];
    assert([events.lastObject[@"images"] count] == 4 && [events.lastObject[@"text"] isEqual:@"请对比图片"]);
    [chat receive:@{@"type":@"result", @"op":@"send", @"ok":@YES}];
    assert(!send.enabled && !editor.string.length && previews.hidden && !previews.subviews.count);
    [chat receive:@{@"type":@"view", @"enabled":@YES, @"messages":@[
        @{@"role":@"user", @"text":@"", @"imageCount":@1}]}];
    assert([[[chat valueForKey:@"history"] string] containsString:@"[图片 × 1]"]);
}

int main(void) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        [NSApp finishLaunching];
        events = [NSMutableArray array];
        TestChat *chat = [TestChat new];
        NSString *path = NSProcessInfo.processInfo.environment[@"COBOT_CHAT_AVATAR"] ?: @"avatars/inkdot/portrait/idle.png";
        NSData *data = [NSData dataWithContentsOfFile:path];
        assert(data.length);
        NSDictionary *setup = @{@"lang":@"zh", @"options":@{@"nickname":@"CoBot", @"talk":@NO},
            @"portrait":[@"data:image/png;base64," stringByAppendingString:[data base64EncodedStringWithOptions:0]]};
        [chat configure:setup];
        NSRect anchor = NSMakeRect(20, 20, 112, 112);
        [chat showAt:anchor tab:@"chat"];
        assert(chat.visible);
        assert([events.lastObject[@"type"] isEqual:@"panel"] && [events.lastObject[@"visible"] boolValue]);
        NSPanel *panel = [chat valueForKey:@"panel"];
        assert(NSContainsRect(panel.screen.visibleFrame, panel.frame));
        assert(panel.styleMask & NSWindowStyleMaskNonactivatingPanel);
        NSTextView *editor = [chat valueForKey:@"editor"];
        NSTextView *history = [chat valueForKey:@"history"];
        assert(!editor.editable && !history.editable);
        NSDictionary *task = @{@"title":@"优化项目文档", @"id":@"task-id", @"active":@YES, @"status":@"running",
            @"projects":@[@{@"workspace":@"blog", @"title":@"整理中英文 README", @"status":@"complete"},
                @{@"workspace":@"nanoGPT", @"title":@"检查文档链接", @"status":@"running"}]};
        checkTranscript(chat, panel, history);
        checkSources(chat, panel, history);
        NSMutableDictionary *state = [@{@"type":@"view", @"enabled":@YES, @"running":@NO,
            @"tasks":@[task], @"draft":@"",
            @"messages":@[@{@"id":@"2", @"role":@"user", @"text":@"我的项目文档整理得怎么样了？"},
                @{@"id":@"3", @"role":@"assistant", @"text":@"博客的中英文 README 都更新好了。nanoGPT 还有两处链接需要检查，完成后我会告诉你。"},
                @{@"id":@"4", @"role":@"user", @"text":@"明天上午 9 点提醒我检查一下。"},
                @{@"id":@"5", @"role":@"assistant", @"text":@"好的，我会在明天上午 9 点提醒你。"}]} mutableCopy];
        [chat receive:state.copy];
        assert(![chat valueForKey:@"voice"] && [history.string containsString:@"nanoGPT"] && editor.editable);
        assert(panel.firstResponder == editor);
        [chat drop:@[@"/example/notes.md"]];
        assert([events.lastObject[@"type"] isEqual:@"drop"]);
        NSDictionary *file = @{@"token":@"@blog/notes.md", @"path":@"notes.md", @"workspace":@"blog-id"};
        [chat receive:@{@"type":@"result", @"op":@"drop", @"ok":@YES, @"files":@[file]}];
        assert([events.lastObject[@"type"] isEqual:@"drop"] && [editor.string isEqual:@"@blog/notes.md "]);
        [editor insertText:@"帮我整理一下" replacementRange:editor.selectedRange];
        [chat updateControls];
        [panel setAppearance:[NSAppearance appearanceNamed:NSAppearanceNameAqua]];
        preview(chat, @"chat");
        [chat send];
        [chat send];
        assert(events.count == 3 && [events.lastObject[@"type"] isEqual:@"send"]);
        assert([events.lastObject[@"files"] isEqual:@[file]]);
        assert(!editor.editable);
        [chat receive:@{@"type":@"result", @"op":@"send", @"ok":@NO, @"error":@"file_unavailable"}];
        assert([editor.string containsString:@"@blog/notes.md"] && editor.editable);
        [chat send];
        [chat receive:@{@"type":@"result", @"op":@"send", @"ok":@YES}];
        assert(!editor.string.length);
        checkImages(chat, data);
        state[@"running"] = @YES;
        state[@"draft"] = @"正在检查项目文档";
        [chat receive:state.copy];
        assert([history.string containsString:@"正在检查项目文档"]);
        [panel setAppearance:[NSAppearance appearanceNamed:NSAppearanceNameDarkAqua]];
        preview(chat, @"stream");
        [chat stop];
        assert([events.lastObject[@"type"] isEqual:@"cancel"]);
        [chat receive:@{@"type":@"result", @"op":@"cancel", @"ok":@YES}];
        state[@"draft"] = [@"一段较长的输出。\n" stringByPaddingToLength:2100 withString:@"一段较长的输出。\n" startingAtIndex:0];
        [chat receive:state.copy];
        preview(chat, @"long");
        assert(NSMaxY(history.visibleRect) >= NSMaxY(history.bounds)-20);
        [history scrollPoint:NSMakePoint(0, 12)];
        history.selectedRange = [history.string rangeOfString:@"nanoGPT"];
        state[@"draft"] = [state[@"draft"] stringByAppendingString:@"继续输出。"];
        [chat receive:state.copy];
        assert(NSMinY(history.visibleRect) <= 16);
        assert([[history.string substringWithRange:history.selectedRange] isEqual:@"nanoGPT"]);
        assert([history.string hasSuffix:@"继续输出。"]);
        [chat receive:@{@"type":@"view", @"enabled":@YES, @"running":@YES,
            @"messages":@[], @"draft":@"## 更新后的回复"}];
        assert([history.string isEqual:@"CoBot\n更新后的回复"]);
        [chat receive:state.copy];
        editor.string = @"草稿";
        [chat showAt:anchor tab:@"tasks"];
        preview(chat, @"tasks");
        NSSegmentedControl *tabs = [chat valueForKey:@"tabs"];
        assert(tabs.segmentCount == 2 && tabs.selectedSegment == 1);
        NSScrollView *feed = [chat valueForKey:@"feed"];
        NSButton *cancel = feed.documentView.subviews.firstObject;
        assert([cancel isKindOfClass:NSButton.class] && [cancel.title isEqual:@"取消"]);
        [chat cancelItem:cancel];
        assert(![events.lastObject[@"type"] isEqual:@"cancelTask"]);
        cancel = feed.documentView.subviews.firstObject;
        assert([cancel.title isEqual:@"确认取消"]);
        [chat cancelItem:cancel];
        assert([events.lastObject[@"type"] isEqual:@"cancelTask"] && [events.lastObject[@"id"] isEqual:@"task-id"]);
        [chat receive:@{@"type":@"result", @"op":@"cancelTask", @"ok":@YES}];
        [chat showAt:anchor tab:@"chat"];
        assert([editor.string isEqual:@"草稿"] && [history.string containsString:@"nanoGPT"]);
        [chat receive:@{@"type":@"view", @"error":@"unavailable"}];
        assert(![history.string containsString:@"nanoGPT"] && !editor.editable && !editor.string.length);
        [chat close];
        assert(!chat.visible && !history.string.length && ![events.lastObject[@"visible"] boolValue]);
        [chat receive:state.copy];
        assert(![chat valueForKey:@"view"]);
        [chat showAt:anchor tab:@"chat"];
        [chat receive:state.copy];
        editor = [chat valueForKey:@"editor"];
        editor.string = @"未发送的草稿";
        [chat suspend];
        assert(!chat.visible && !editor.string.length && ![chat valueForKey:@"view"]);
        NSUInteger count = events.count;
        [chat showAt:anchor tab:@"chat"];
        [chat receive:state.copy];
        editor = [chat valueForKey:@"editor"];
        assert(editor.editable && [editor.string isEqual:@"未发送的草稿"]);
        assert(events.count == count + 1 && [events.lastObject[@"type"] isEqual:@"panel"]);
        editor.string = @"";
        NSPasteboard *board = NSPasteboard.pasteboardWithUniqueName;
        [board setData:data forType:NSPasteboardTypePNG];
        assert([chat pasteImages:board]);
        [board releaseGlobally];
        [chat suspend];
        [chat showAt:anchor tab:@"chat"];
        [chat receive:state.copy];
        assert([[chat valueForKey:@"_send"] isEnabled] && ![[chat valueForKey:@"previews"] isHidden]);
        [[chat valueForKey:@"editor"] setString:@"放弃这条图文草稿"];
        [chat suspend];
        [chat close];
        [chat showAt:anchor tab:@"chat"];
        assert(![[[chat valueForKey:@"editor"] string] length] && [[chat valueForKey:@"previews"] isHidden]);
        [chat close];
    }
}
